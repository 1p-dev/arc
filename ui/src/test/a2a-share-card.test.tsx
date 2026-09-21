/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { ShareCard } from "@/components/a2a/ShareCard";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { A2A_NEUTRAL_SHARE_NAME, publicationCard, type A2aPublicationRow } from "@/lib/a2a-connections";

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
