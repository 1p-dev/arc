/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { ShareCard } from "@/components/a2a/ShareCard";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import {
  A2A_NEUTRAL_SHARE_NAME,
  importedLocalAgent,
  ownPublicationAgent,
  publicationCard,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { getAgentAvatarUrl, setGatewayBaseUrl } from "@/lib/agentAvatar";

/**
 * The one card, and the rule that keeps it safe to render.
 *
 * A share card shows a name, a description and a face that came, one way or
 * another, from another installation. The property that matters is that the
 * PICTURE is always a path this installation serves: an absolute URL in an
 * `<img src>` is a request from the operator's browser to a stranger's host
 * every time a chat renders, and a tracking pixel with it.
 */

afterEach(cleanup);

const LOCAL_PATH = "/__avatars__/shared/acme-researcher?v=abc";

describe("the share card", () => {
  it("shows the name, the description and the local picture", () => {
    render(
      <ShareCard
        card={{ displayName: "Rae", description: "Reads long documents.", avatarPath: LOCAL_PATH, fetched: true }}
      />,
    );
    expect(screen.getByText("Rae")).toBeInTheDocument();
    expect(screen.getByText("Reads long documents.")).toBeInTheDocument();
    expect(screen.getByRole("presentation", { hidden: true })).toHaveAttribute("src", LOCAL_PATH);
  });

  it("will not put an address on somebody else's host into an img", () => {
    // The rule `remoteAuthorPresentation.ts` applies to a peer-scoped author,
    // applied here: the runtime only ever sends a local path, and this is what
    // keeps that true if something upstream stops being careful.
    for (const hostile of [
      "https://tracker.example/pixel.png",
      "//tracker.example/pixel.png",
      "data:image/svg+xml,<svg onload=alert(1)/>",
      "javascript:alert(1)",
    ]) {
      cleanup();
      render(<ShareCard card={{ displayName: "Rae", avatarPath: hostile, fetched: true }} />);
      const image = screen.getByRole("presentation", { hidden: true });
      expect(image.getAttribute("src"), hostile).not.toContain("tracker.example");
      expect(image.getAttribute("src"), hostile).not.toContain("javascript:");
    }
  });

  it("draws a neutral card when nobody wrote a profile", () => {
    render(<ShareCard card={{ displayName: A2A_NEUTRAL_SHARE_NAME, fetched: true }} />);
    expect(screen.getByText(A2A_NEUTRAL_SHARE_NAME)).toBeInTheDocument();
    // Not an error state: this is exactly what a published agent whose
    // operator wrote nothing looks like.
    expect(screen.queryByText(/could not read the details/)).not.toBeInTheDocument();
  });

  it("says so, honestly, when the other installation could not be read", () => {
    render(<ShareCard card={{ displayName: A2A_NEUTRAL_SHARE_NAME, fetched: false }} />);
    expect(screen.getByText(/could not read the details/)).toBeInTheDocument();
  });

  it("says an agent was shared with you, in words rather than in a colour, on an import only", () => {
    render(<ShareCard card={{ displayName: "Rae", fetched: true }} direction="import" />);
    // A badge that is only a tint says nothing to a screen reader and nothing
    // in forced colours. The roster's own badge, so one fact has one wording.
    expect(screen.getByText("Shared with you")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });

  it.each([["export" as const], [undefined]])(
    "never says so about an agent this installation shares (direction %s)",
    (direction) => {
      // The identity half. The card drew the badge everywhere, so the owner's own
      // list told them their agent was somebody else's. An unknown direction gets
      // no badge either: a missing mark is an omission, a wrong one is false.
      render(<ShareCard card={{ displayName: "Rae", fetched: true }} direction={direction} />);
      expect(screen.getByText("Rae")).toBeInTheDocument();
      expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    },
  );

  it("turns a publication row into a card without inventing anything", () => {
    const row = {
      publicationId: "pub-1",
      hostPeerId: "peer-1",
      hostAgentId: "internal-research-bot",
      isLocal: false,
      displayName: "Rae",
      description: "Reads long documents.",
      avatarPath: LOCAL_PATH,
      createdAtMs: 1,
    } satisfies A2aPublicationRow;
    expect(publicationCard(row)).toEqual({
      displayName: "Rae",
      description: "Reads long documents.",
      avatarPath: LOCAL_PATH,
      fetched: true,
    });
    // A row with no profile is the neutral card, NOT the agent's own id: the
    // id is the internal name the ruling keeps off a shared surface.
    expect(publicationCard({ ...row, displayName: undefined, description: undefined })).toEqual({
      displayName: A2A_NEUTRAL_SHARE_NAME,
      avatarPath: LOCAL_PATH,
      fetched: true,
    });
    expect(publicationCard(undefined)).toEqual({ displayName: A2A_NEUTRAL_SHARE_NAME, fetched: true });
  });
});

/**
 * Whose face a card wears.
 *
 * The operator's report of 2026-09-21: the Connections cards did not show the
 * agents' own pictures. A card about one of OUR agents drew a face generated
 * from the share's name, so the same agent wore one face in the roster and
 * another on the page that shares it; a card about an import with no picture
 * did the same. The rule now has one owner: a card about an agent this
 * instance has asks `lib/agentAvatar.ts` about THAT agent.
 */
describe("whose face the share card draws", () => {
  const face = () => screen.getByRole("presentation", { hidden: true }).getAttribute("src");

  it("draws one of our agents with its own picture, which no share card carries", () => {
    const agent = { id: "researcher", name: "Researcher", identity: { avatarUrl: "/__avatars__/researcher?v=k1" } };
    render(<ShareCard card={{ displayName: "Rae", fetched: true }} agent={agent} direction="export" />);
    expect(face()).toBe("/__avatars__/researcher?v=k1");
    // The one owner's answer, whatever that is: the card does not have its own.
    expect(face()).toBe(getAgentAvatarUrl(agent));
  });

  it("draws our agent's picture when the page is not on the gateway's origin (dev server, Sidekick panel)", () => {
    // The roster row carries the runtime's bare path; the one resolver adds the
    // gateway address. The agents monitor used to add it at load time, and the
    // card's same-origin check then threw every picture away (2026-09-23).
    setGatewayBaseUrl("https://gateway.test");
    try {
      const agent = { id: "researcher", name: "Researcher", identity: { avatarUrl: "/__avatars__/researcher?v=k1" } };
      render(<ShareCard card={{ displayName: "Rae", fetched: true }} agent={agent} direction="export" />);
      expect(face()).toBe("https://gateway.test/__avatars__/researcher?v=k1");
    } finally {
      setGatewayBaseUrl("");
    }
  });

  it("gives an agent with no picture the face every other surface gives it, not one made from the share's name", () => {
    const agent = { id: "researcher", name: "Researcher" };
    render(<ShareCard card={{ displayName: "Rae", fetched: true }} agent={agent} direction="export" />);
    const own = face();
    expect(own).toBe(getAgentAvatarUrl(agent));
    // The roster falls back to a bare `{ id }` when it has no row, and that is
    // the same face too: one seed, the agent's id on this instance.
    expect(own).toBe(getAgentAvatarUrl({ id: "researcher" }));

    // A control: the same card with no agent really is a different face, so the
    // assertions above are about the agent and not about the fallback service.
    cleanup();
    render(<ShareCard card={{ displayName: "Rae", fetched: true }} direction="export" />);
    expect(face()).not.toBe(own);
  });

  it("draws an import from its roster row, and from the card while the roster has not answered", () => {
    const rosterPath = "/__avatars__/shared/a2a%3Apeer_1%3Aplanner?v=new";
    const roster = [{ id: "a2a:peer_1:planner", name: "Planner", identity: { avatarUrl: rosterPath } }];
    const row = { localAgentId: "a2a:peer_1:planner" };

    render(
      <ShareCard
        card={{ displayName: "Planner", avatarPath: LOCAL_PATH, fetched: true }}
        agent={importedLocalAgent(row, roster)}
        direction="import"
      />,
    );
    // The roster's, stamp and all: a refreshed picture is a new `?v=`, and the
    // roster is what every other surface reads it from.
    expect(face()).toBe(rosterPath);

    cleanup();
    render(
      <ShareCard
        card={{ displayName: "Planner", avatarPath: LOCAL_PATH, fetched: true }}
        agent={importedLocalAgent(row, [])}
        direction="import"
      />,
    );
    expect(face()).toBe(LOCAL_PATH);

    // No picture anywhere: the roster's generated face, not the name's.
    cleanup();
    render(
      <ShareCard card={{ displayName: "Planner", fetched: true }} agent={importedLocalAgent(row, [])} direction="import" />,
    );
    expect(face()).toBe(getAgentAvatarUrl({ id: "a2a:peer_1:planner" }));
  });

  it("will not put an absolute address into an img because a roster row carried one", () => {
    // `getAgentAvatarUrl` passes an absolute URL straight through. A roster
    // row's path is one this runtime built, and this is the check that keeps
    // the card same-origin if that ever stops being true.
    for (const hostile of ["https://tracker.example/pixel.png", "//tracker.example/pixel.png"]) {
      cleanup();
      render(
        <ShareCard
          card={{ displayName: "Planner", fetched: true }}
          agent={{ id: "a2a:peer_1:planner", identity: { avatarUrl: hostile } }}
          direction="import"
        />,
      );
      expect(face(), hostile).not.toContain("tracker.example");
    }
  });

  it("never looks a peer's agent up in our roster by the peer's own id for it", () => {
    const theirs = {
      publicationId: "pub-2",
      hostPeerId: "peer-1",
      // Their private word for their agent, which happens to be an id of ours.
      hostAgentId: "researcher",
      isLocal: false,
      createdAtMs: 1,
    } satisfies A2aPublicationRow;
    const roster = [{ id: "researcher", identity: { avatarUrl: "/__avatars__/researcher?v=k1" } }];
    expect(ownPublicationAgent(theirs, roster)).toBeUndefined();
    expect(ownPublicationAgent(undefined, roster)).toBeUndefined();

    // Ours: the roster row, or the bare id while the roster has not answered.
    const ours = { ...theirs, isLocal: true };
    expect(ownPublicationAgent(ours, roster)).toBe(roster[0]);
    expect(ownPublicationAgent(ours, [])).toEqual({ id: "researcher" });
  });
});

describe("the share card inside a pairing notice", () => {
  it("draws the agent the notice is about, with the local picture", () => {
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "a2a-pair-approved",
            severity: "info",
            data: { grantId: "grant-1", direction: "import", profile: { displayName: "Rae", avatarPath: LOCAL_PATH } },
          }}
          text="Rae on Nordvik is now available here."
        />
      </MemoryRouter>,
    );
    const card = screen.getByRole("status");
    expect(within(card).getByText("Rae")).toBeInTheDocument();
    expect(within(card).getByRole("presentation", { hidden: true })).toHaveAttribute("src", LOCAL_PATH);
  });

  it("renders an older entry with no profile exactly as it always did", () => {
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{ type: "a2a-pair-revoked", severity: "info", data: { grantId: "grant-1", direction: "import" } }}
          text="Access to Rae on Nordvik has ended."
        />
      </MemoryRouter>,
    );
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Access to Rae on Nordvik has ended.");
    expect(within(card).queryByRole("presentation", { hidden: true })).not.toBeInTheDocument();
  });

  it("drops a stored avatar path this installation did not write", () => {
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "a2a-pair-approved",
            severity: "info",
            data: {
              grantId: "grant-1",
              direction: "import",
              profile: { displayName: "Rae", avatarPath: "https://tracker.example/pixel.png" },
            },
          }}
          text="Rae on Nordvik is now available here."
        />
      </MemoryRouter>,
    );
    const image = within(screen.getByRole("status")).getByRole("presentation", { hidden: true });
    expect(image.getAttribute("src")).not.toContain("tracker.example");
  });
});

/**
 * Whose agent a pairing notice is about.
 *
 * The three chat cards pass the notice's own direction to the card, and this is
 * the pin on both halves. It went missing once already: `A2aPairCard` passed no
 * direction at all after the card stopped badging unconditionally, so every
 * notice lost the mark rather than only the wrong ones. An omission looks like
 * nothing and reads like an agreement that there was nothing to say.
 */
describe("the badge on a pairing notice", () => {
  function notice(data: Record<string, unknown>) {
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{ type: "a2a-pair-approved", severity: "info", data }}
          text="Rae on Nordvik is now available here."
        />
      </MemoryRouter>,
    );
    return screen.getByRole("status");
  }

  it("marks an agent another installation shares with us", () => {
    const card = notice({ grantId: "grant-1", direction: "import", profile: { displayName: "Rae" } });
    expect(card.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });

  it("never marks one of ours that somebody else was given access to", () => {
    // The export notice is about an agent that runs HERE. "Shared with you" on
    // it tells the owner their own agent belongs to somebody else.
    const card = notice({ grantId: "grant-1", direction: "export", profile: { displayName: "Rae" } });
    expect(card.querySelector("[data-remote-agent-badge]")).toBeNull();
  });

  it("says nothing at all about an entry written before notices carried a direction", () => {
    const card = notice({ grantId: "grant-1", profile: { displayName: "Rae" } });
    expect(card.querySelector("[data-remote-agent-badge]")).toBeNull();
    // A control, so the case above is a missing BADGE rather than a missing card.
    expect(within(card).getByText("Rae")).toBeInTheDocument();
  });

  it("refuses a direction that is not one of the two", () => {
    // Stored data. A string that is not in the vocabulary must not reach the
    // card as though it were, because the card branches on it.
    const card = notice({ grantId: "grant-1", direction: "sideways", profile: { displayName: "Rae" } });
    expect(card.querySelector("[data-remote-agent-badge]")).toBeNull();
  });
});
