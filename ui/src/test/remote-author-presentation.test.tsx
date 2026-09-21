/** @vitest-environment jsdom */

// The rules that decide how somebody on another instance is shown, and the one
// line the composer says about where the words go. Both are pure -- the module
// makes the decision so no component parses an A2A shape -- so this suite is
// the cheap half of the pinning; `team-chat-message-card.test.tsx` renders the
// card that consumes it.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ExternalAudienceNotice } from "@/components/chat/ExternalAudienceNotice";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { externalAudienceNotice } from "@/lib/a2a-connections";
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

  it("scopes the generated face to the peer, so two people with one name differ", () => {
    const a = remoteAuthorAvatarSubject({ ...human, peerId: "peer_1" });
    const b = remoteAuthorAvatarSubject({ ...human, peerId: "peer_2" });
    expect(a.id).not.toBe(b.id);
    expect(getAgentAvatarUrl(a)).not.toBe(getAgentAvatarUrl(b));
  });

  it("cannot collide with a local agent's face", () => {
    // The seed carries the a2a prefix and the peer, so a remote author called
    // "main" does not borrow the lead agent's brand mark.
    const subject = remoteAuthorAvatarSubject({ ...human, displayName: "main" });
    expect(subject.id).not.toBe("main");
    expect(getAgentAvatarUrl(subject)).toBe(getAgentAvatarUrl({ id: subject.id }));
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

  it("draws this instance's own notice as a quiet line, never as anybody's bubble", () => {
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
