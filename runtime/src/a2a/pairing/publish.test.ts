/**
 * Offering one of this instance's agents, and WHOSE choice each part of it is.
 *
 * The project a hosted conversation belongs to is the publisher's (operator
 * ruling, 2026-09-20). A peer never names one: the pairing wire has no field
 * for it, so the only way in is this call, made by somebody with the operator's
 * pairing scope on this instance.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, linkEntity } from "../../projects/store.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { isA2aShareTokenShape } from "../share-token.js";
import { findA2aPublishedAgentByShareToken, getA2aPublicationProjectId } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import { listA2aPublications, publishLocalAgent, unpublishLocalAgent } from "./publish.js";

const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const ORIGIN = "https://acme.example";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-publish-");
  env.writeAgentsConfig([{ id: "main" }, { id: "researcher" }]);
});

afterEach(() => {
  env.dispose();
});

describe("the share link and the profile on its card", () => {
  it("mints an unguessable link, and the link names no agent", async () => {
    const result = await publishLocalAgent({
      agentId: "researcher",
      displayName: "Rae",
      description: "Reads long documents.",
      origin: ORIGIN,
      caller: OPERATOR,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // THE WHOLE POINT OF THE TOKEN. An agent id is a guessable word, which is
    // why the card at the protocol endpoint is blank; the link is unguessable,
    // so the card behind it can carry a name and a face.
    expect(result.shareUrl).toContain("/__a2a__/share/");
    expect(result.shareUrl).not.toContain("researcher");
    expect(isA2aShareTokenShape(result.publication.shareToken)).toBe(true);
    expect(result.publication.displayName).toBe("Rae");
    expect(result.publication.description).toBe("Reads long documents.");
  });

  it("keeps the link when the profile is edited, and rotates it only when asked", async () => {
    const first = await publishLocalAgent({
      agentId: "researcher",
      displayName: "Rae",
      origin: ORIGIN,
      caller: OPERATOR,
    });
    // Fixing a typo must not silently break a link somebody is already holding.
    const edited = await publishLocalAgent({
      agentId: "researcher",
      description: "Now with a description.",
      origin: ORIGIN,
      caller: OPERATOR,
    });
    expect(first.ok && edited.ok && edited.shareUrl).toBe(first.ok ? first.shareUrl : "");

    const rotated = await publishLocalAgent({ agentId: "researcher", newLink: true, origin: ORIGIN, caller: OPERATOR });
    expect(rotated.ok && rotated.shareUrl).not.toBe(first.ok ? first.shareUrl : "");
    // And it is the same publication: grants and conversations reference it,
    // so a rotation must not mint a second row.
    expect(rotated.ok && rotated.publication.publicationId).toBe(first.ok ? first.publication.publicationId : "");
  });

  it("clears a description with the empty string, rather than reading it as absent", async () => {
    await publishLocalAgent({ agentId: "researcher", description: "Temporary.", origin: ORIGIN, caller: OPERATOR });
    const cleared = await publishLocalAgent({
      agentId: "researcher",
      description: "",
      origin: ORIGIN,
      caller: OPERATOR,
    });
    expect(cleared.ok && cleared.publication.description).toBeUndefined();
  });

  it("refuses a name or a description this instance will not put on a card", async () => {
    // TOLD, NOT SILENTLY CORRECTED. These are words an operator typed or
    // pasted, and a runtime that quietly repaired them would show a name
    // nobody wrote to the people the link is sent to.
    const reordering = await publishLocalAgent({
      agentId: "researcher",
      displayName: "Rae\u202Eevil",
      origin: ORIGIN,
      caller: OPERATOR,
    });
    expect(reordering).toMatchObject({ ok: false, reason: "invalid_profile" });
    const tooLong = await publishLocalAgent({
      agentId: "researcher",
      description: "x".repeat(1000),
      origin: ORIGIN,
      caller: OPERATOR,
    });
    expect(tooLong).toMatchObject({ ok: false, reason: "invalid_profile" });
    // Nothing was written: a refused publish leaves no half-made publication.
    expect(listA2aPublications()).toHaveLength(0);
  });

  it("leaves NO working link when the operator stops sharing, and a new one when it is published again", async () => {
    // "Stop sharing this" means no link works. Revoking the grants stops the
    // peers who were approved; clearing the token stops everyone who was
    // merely sent the link. It used to ROTATE the token, which left a fresh
    // working link on a row the page still listed as shared.
    const published = await publishLocalAgent({ agentId: "researcher", origin: ORIGIN, caller: OPERATOR });
    expect(published.ok).toBe(true);
    if (!published.ok) {
      return;
    }
    const publicationId = published.publication.publicationId;
    const before = published.publication.shareToken ?? "";
    expect(findA2aPublishedAgentByShareToken(before)?.publicationId).toBe(publicationId);

    const stopped = await unpublishLocalAgent({ publicationId, caller: OPERATOR });
    expect(stopped.ok).toBe(true);

    // The row stays, for the grants and chats that point at it, with no token:
    // the old link names nothing, and there is no new one to find.
    const after = listA2aPublications().find((row) => row.publicationId === publicationId);
    expect(after).toBeDefined();
    expect(after?.shareToken).toBeUndefined();
    expect(findA2aPublishedAgentByShareToken(before)).toBeNull();

    // Publishing it again shares the same row with a NEW link.
    const again = await publishLocalAgent({ agentId: "researcher", origin: ORIGIN, caller: OPERATOR });
    expect(again.ok && again.publication.publicationId).toBe(publicationId);
    const fresh = again.ok ? (again.publication.shareToken ?? "") : "";
    expect(isA2aShareTokenShape(fresh)).toBe(true);
    expect(fresh).not.toBe(before);
    expect(findA2aPublishedAgentByShareToken(before)).toBeNull();
    expect(findA2aPublishedAgentByShareToken(fresh)?.publicationId).toBe(publicationId);
  });
});

describe("an agent somebody else shares with us", () => {
  // Operator, 2026-09-23: "make sure an agent cant share another shared agent".
  // An imported agent runs on another installation; re-publishing it would hand
  // out access that installation granted to us alone.
  it("cannot be shared onwards, and nothing is written", async () => {
    env.writeAgentsConfig([{ id: "main" }, { id: "their-rae", runtime: { type: "a2a" } }]);
    const result = await publishLocalAgent({ agentId: "their-rae", origin: ORIGIN, caller: OPERATOR });
    expect(result).toMatchObject({ ok: false, reason: "imported_agent" });
    expect(listA2aPublications()).toEqual([]);
  });

  it("cannot be shared onwards by an agent either", async () => {
    env.writeAgentsConfig([{ id: "main" }, { id: "their-rae", runtime: { type: "a2a" } }]);
    const result = await publishLocalAgent({
      agentId: "their-rae",
      origin: ORIGIN,
      caller: { kind: "agent", agentId: "main", scopes: [A2A_PAIRING_SCOPE] } as A2aPairingCaller,
    });
    expect(result).toMatchObject({ ok: false, reason: "imported_agent" });
    expect(listA2aPublications()).toEqual([]);
  });
});

describe("publishing into a project", () => {
  it("files the publication where the publisher said", async () => {
    const project = createProject({ name: "Acme" });
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: OPERATOR,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.publication.projectId).toBe(project.id);
    expect(getA2aPublicationProjectId(result.publication.publicationId)).toBe(project.id);
  });

  it("refuses a project this instance does not have, and writes nothing", async () => {
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: "no-such-project",
      caller: OPERATOR,
    });
    // Filed into nothing would surface a section later as a conversation with
    // no home, so it is refused here where an operator can read it.
    expect(result).toMatchObject({ ok: false, reason: "unknown_project" });
  });

  it("leaves the project alone when a later publish does not mention it", async () => {
    const project = createProject({ name: "Acme" });
    const first = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: OPERATOR,
    });
    const renamed = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      displayName: "Rae",
      caller: OPERATOR,
    });
    expect(first.ok && renamed.ok && renamed.publication.projectId).toBe(project.id);
  });

  it("clears it back to the instance's default when the publisher says null", async () => {
    const project = createProject({ name: "Acme" });
    await publishLocalAgent({ agentId: "researcher", origin: ORIGIN, projectId: project.id, caller: OPERATOR });
    const cleared = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: null,
      caller: OPERATOR,
    });
    expect(cleared.ok && cleared.publication.projectId).toBeUndefined();
    // Absent is not "no project": it is the instance's default, resolved where
    // a conversation is filed rather than stamped on the row.
    expect(cleared.ok && getA2aPublicationProjectId(cleared.publication.publicationId)).toBeNull();
  });
});

describe("which projects a caller may publish into", () => {
  it("refuses an agent a project it is not a member of", async () => {
    const project = createProject({ name: "Finance" });
    // Management authority is granted to an agent unconditionally, and the
    // check behind `unknown_project` was `getProject`, which answers existence.
    // So an agent could file its own publication's conversations into any
    // project on the instance -- and section 02 is what reads `projectId`.
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: { kind: "agent", agentId: "researcher" },
    });
    expect(result).toMatchObject({ ok: false, reason: "unknown_project" });
  });

  it("refuses an agent caller this instance cannot even name", async () => {
    const project = createProject({ name: "Finance" });
    // No agent id is no membership. An unidentifiable caller has nothing to
    // check, so it is refused rather than waved through.
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: { kind: "agent" },
    });
    expect(result).toMatchObject({ ok: false, reason: "unknown_project" });
  });

  it("lets an agent publish into a project it belongs to", async () => {
    const project = createProject({ name: "Research" });
    linkEntity("agent", "researcher", project.id);
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: { kind: "agent", agentId: "researcher" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.publication.projectId).toBe(project.id);
  });

  it("still lets the operator publish into any project this instance has", async () => {
    const project = createProject({ name: "Finance" });
    // The person holds the instance's pairing scope. Membership is a rule about
    // what an AGENT may reach on its operator's behalf, not a rule about the
    // operator.
    const result = await publishLocalAgent({
      agentId: "researcher",
      origin: ORIGIN,
      projectId: project.id,
      caller: OPERATOR,
    });
    expect(result.ok).toBe(true);
  });
});
