/** @vitest-environment jsdom */

// The rules that decide how somebody on another instance is shown, and the one
// line the composer says about where the words go. Both are pure -- the module
// makes the decision so no component parses an A2A shape -- so this suite is
// the cheap half of the pinning; `team-chat-message-card.test.tsx` renders the
// card that consumes it.

import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ExternalAudienceNotice } from "@/components/chat/ExternalAudienceNotice";
import { PERSON_AVATAR_URL, getAgentAvatarUrl } from "@/lib/agentAvatar";
import { A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME, REMOTE_OPERATOR_NAME, externalAudienceNotice } from "@/lib/a2a-connections";
import {
  readTeamChatRemoteAuthor,
  remoteAuthorAvatarSubject,
  remoteAuthorPresentation,
} from "@/lib/remoteAuthorPresentation";

const human = { kind: "human" as const, displayName: "Robin", peerId: "peer_1" };
const agent = { kind: "agent" as const, displayName: "Planner", peerId: "peer_1" };

describe("readTeamChatRemoteAuthor", () => {
  it("reads a complete block", () => {
    expect(readTeamChatRemoteAuthor({ ...human, avatarRef: "/__avatars__/x" })).toEqual({
      kind: "human",
      displayName: "Robin",
      peerId: "peer_1",
      avatarRef: "/__avatars__/x",
    });
  });

  it("refuses half an attribution rather than rendering it beside somebody's words", () => {
    // Each of these is one field short of an attribution. Undefined is the
    // honest answer: the caller then shows its ordinary remote-agent
    // attribution instead of a name it made up.
    expect(readTeamChatRemoteAuthor({ kind: "human", displayName: "Robin" })).toBeUndefined();
    expect(readTeamChatRemoteAuthor({ kind: "human", peerId: "peer_1" })).toBeUndefined();
    expect(readTeamChatRemoteAuthor({ displayName: "Robin", peerId: "peer_1" })).toBeUndefined();
    expect(readTeamChatRemoteAuthor({ ...human, kind: "operator" })).toBeUndefined();
    expect(readTeamChatRemoteAuthor({ ...human, displayName: "   " })).toBeUndefined();
    expect(readTeamChatRemoteAuthor(undefined)).toBeUndefined();
    expect(readTeamChatRemoteAuthor([human])).toBeUndefined();
  });
});

describe("remoteAuthorAvatarSubject", () => {
  it("never puts a peer-supplied URL in front of the browser", () => {
    for (const ref of [
      "https://peer.example/avatar.png",
      "http://peer.example/avatar.png",
      "//peer.example/avatar.png",
      "/\\peer.example/avatar.png",
      "data:image/png;base64,AAAA",
      "blob:https://peer.example/1",
      "javascript:alert(1)",
    ]) {
      const subject = remoteAuthorAvatarSubject({ ...human, avatarRef: ref });
      expect(subject.identity.avatarUrl).toBeUndefined();
      // The existing safe handling then draws the deterministic fallback, so
      // the operator's browser never makes a request to the peer's host.
      expect(getAgentAvatarUrl(subject)).not.toContain("peer.example");
    }
  });

  it("keeps a reference this instance resolved for itself", () => {
    const subject = remoteAuthorAvatarSubject({ ...human, avatarRef: "/__avatars__/a2a-robin" });
    expect(subject.identity.avatarUrl).toBe("/__avatars__/a2a-robin");
  });

  it("draws a person with no picture as the anonymous person, not a generated face", () => {
    for (const kind of ["human", "visitor"] as const) {
      const subject = remoteAuthorAvatarSubject({ ...human, kind });
      expect(getAgentAvatarUrl(subject), kind).toBe(PERSON_AVATAR_URL);
    }
    // A picture of theirs still wins.
    const pictured = remoteAuthorAvatarSubject({ ...human, avatarRef: "/__avatars__/shared/peer-robin" });
    expect(getAgentAvatarUrl(pictured)).toBe("/__avatars__/shared/peer-robin");
    // An agent keeps its generated face.
    expect(getAgentAvatarUrl(remoteAuthorAvatarSubject(agent))).not.toBe(PERSON_AVATAR_URL);
  });

  it("scopes an agent's generated face to the peer, so two agents with one name differ", () => {
    const a = remoteAuthorAvatarSubject({ ...agent, peerId: "peer_1" });
    const b = remoteAuthorAvatarSubject({ ...agent, peerId: "peer_2" });
    expect(a.id).not.toBe(b.id);
    expect(getAgentAvatarUrl(a)).not.toBe(getAgentAvatarUrl(b));
  });

  it("cannot collide with a local agent's face", () => {
    // The seed carries the a2a prefix and the peer, so a remote author called
    // "main" does not borrow the lead agent's brand mark.
    const subject = remoteAuthorAvatarSubject({ ...agent, displayName: "main" });
    expect(subject.id).not.toBe("main");
    expect(getAgentAvatarUrl(subject)).toBe(getAgentAvatarUrl({ id: subject.id }));
    expect(getAgentAvatarUrl(remoteAuthorAvatarSubject({ ...human, displayName: "main" }))).toBe(PERSON_AVATAR_URL);
  });
});

describe("remoteAuthorPresentation", () => {
  it("shows a person under their own name and never as an agent", () => {
    const presentation = remoteAuthorPresentation(human);
    expect(presentation.displayName).toBe("Robin");
    expect(presentation.remoteAgent).toBe(false);
    expect(presentation.preferLocalAgentIdentity).toBe(false);
  });

  it("shows an agent as the imported one, badged", () => {
    const presentation = remoteAuthorPresentation(agent);
    expect(presentation.displayName).toBe("Planner");
    expect(presentation.remoteAgent).toBe(true);
    expect(presentation.preferLocalAgentIdentity).toBe(true);
  });

  it("knows this instance's own notice for what it is, never anybody's bubble", () => {
    const notice = readTeamChatRemoteAuthor({ kind: "notice", displayName: "Acme", peerId: "peer-1" });
    expect(notice).toEqual({ kind: "notice", displayName: "Acme", peerId: "peer-1", avatarRef: undefined });
    if (!notice) throw new Error("the notice block was refused");
    const presentation = remoteAuthorPresentation(notice);
    expect(presentation.quietNotice).toBe(true);
    // Nobody spoke: not an imported agent to badge, and no roster row to look up.
    expect(presentation.remoteAgent).toBe(false);
    expect(presentation.preferLocalAgentIdentity).toBe(false);
    // And only a notice is quiet.
    expect(remoteAuthorPresentation(human).quietNotice).toBe(false);
    expect(remoteAuthorPresentation(agent).quietNotice).toBe(false);
  });

  it('shows a person whose instance sent the old fallback "Operator" as "Remote Operator", under the same face', () => {
    const unnamed = { kind: "human" as const, displayName: "Operator", peerId: "peer_1" };
    const presentation = remoteAuthorPresentation(unnamed);
    expect(presentation.displayName).toBe("Remote Operator");
    // The card reads the name off the subject, so the subject says it too ...
    expect(presentation.avatarSubject.name).toBe("Remote Operator");
    expect(presentation.avatarSubject.identity.name).toBe("Remote Operator");
    // ... and the face keeps the seed it always had, so it does not change under them.
    expect(presentation.avatarSubject.id).toBe(remoteAuthorAvatarSubject(unnamed).id);
    // A name somebody chose is theirs: a person called anything else, and an
    // agent or a visitor called "Operator".
    expect(remoteAuthorPresentation(human).displayName).toBe("Robin");
    expect(remoteAuthorPresentation({ ...unnamed, kind: "agent" }).displayName).toBe("Operator");
    expect(remoteAuthorPresentation({ ...unnamed, kind: "visitor" }).displayName).toBe("Operator");
  });

  it("holds the runtime's own two words for an unnamed person, read from their owner", () => {
    // `runtime/src/sessions/remote-author.ts` owns both: the role word an
    // instance sends for a person with no name, and what the receiving side
    // shows instead. The page holds a copy of each for rows stored before the
    // runtime presented the name itself, and it cannot import across the wire
    // (`Dockerfile.ui` builds `ui/` alone), so the owner's source is read here.
    // A word that moved or changed fails this test rather than showing up in a chat.
    const source = readFileSync("../runtime/src/sessions/remote-author.ts", "utf8");
    const wire = source.match(/export const UNNAMED_REMOTE_HUMAN_WIRE_NAME = "([^"]+)";/)?.[1];
    const shown = source.match(/export const UNNAMED_REMOTE_HUMAN_DISPLAY_NAME = "([^"]+)";/)?.[1];
    expect(wire).toBe(A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME);
    expect(shown).toBe(REMOTE_OPERATOR_NAME);
    expect(
      remoteAuthorPresentation({ kind: "human", displayName: wire as string, peerId: "peer_1" }).displayName,
    ).toBe(shown);
  });
});

describe("remoteAuthorPresentation with the speaker's contact", () => {
  const contact = {
    id: "c_robin",
    listId: "list_connections",
    displayName: "Robin Hale",
    handle: "c-7kq2",
    isAgent: false,
    verified: true,
  };

  it("shows the contact's current name and carries the contact, seeding the face on the contact", () => {
    const plain = remoteAuthorPresentation(human);
    const filed = remoteAuthorPresentation(human, contact);
    expect(filed.displayName).toBe("Robin Hale");
    expect(filed.avatarSubject.name).toBe("Robin Hale");
    expect(filed.avatarSubject.identity.name).toBe("Robin Hale");
    expect(filed.contact).toEqual(contact);
    // The People & agents tab's seed, so a party has one face on both; and a
    // person is the anonymous person whatever the seed.
    expect(filed.avatarSubject.id).toBe("contact:c_robin");
    expect(getAgentAvatarUrl(filed.avatarSubject)).toBe(getAgentAvatarUrl(plain.avatarSubject));
    // A rename does not move the seed.
    expect(remoteAuthorPresentation(human, { ...contact, displayName: "Rob" }).avatarSubject.id).toBe("contact:c_robin");
    expect(plain.contact).toBeUndefined();
  });

  it("names an unnamed person by their contact rather than Remote Operator", () => {
    const unnamed = { ...human, displayName: A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME };
    expect(remoteAuthorPresentation(unnamed).displayName).toBe(REMOTE_OPERATOR_NAME);
    expect(remoteAuthorPresentation(unnamed, contact).displayName).toBe("Robin Hale");
  });

  it("draws a filed agent as its contact, not the roster row, with the People tab's face", () => {
    const filed = remoteAuthorPresentation(agent, { ...contact, displayName: "Planner (of Acme)", isAgent: true });
    expect(getAgentAvatarUrl(filed.avatarSubject)).toBe(
      getAgentAvatarUrl({ id: "contact:c_robin", name: "Planner (of Acme)" }),
    );
    expect(filed.displayName).toBe("Planner (of Acme)");
    expect(filed.remoteAgent).toBe(true);
    expect(filed.preferLocalAgentIdentity).toBe(false);
    expect(remoteAuthorPresentation(agent).preferLocalAgentIdentity).toBe(true);
  });

  it("never gives a notice a contact: nobody on the other side said it", () => {
    const notice = { kind: "notice" as const, displayName: "Acme", peerId: "peer_1" };
    const drawn = remoteAuthorPresentation(notice, contact);
    expect(drawn.displayName).toBe("Acme");
    expect(drawn.contact).toBeUndefined();
  });
});

describe("the composer's external audience line", () => {
  it("names the agent and says where the words go", () => {
    const text = externalAudienceNotice("Planner");
    expect(text).toContain("Planner");
    expect(text).toMatch(/sent to the instance/i);
  });

  it("renders as text, not as a colour alone", () => {
    render(<ExternalAudienceNotice agentDisplayName="Planner" />);
    expect(screen.getByText(externalAudienceNotice("Planner"))).toBeTruthy();
  });
});
