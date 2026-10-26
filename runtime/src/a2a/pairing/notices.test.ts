/**
 * What a pairing notice calls the agent it is about.
 *
 * A notice is a PERSISTED SYSTEM ENTRY in the operator's main chat, which a
 * model reads. So the name in it is a model-facing surface, and the operator's
 * ruling of 2026-09-20 applies: what a share shows is authored for the share,
 * and an empty field shows a neutral default rather than internal data.
 *
 * THIS WAS THE THIRD DOOR. The lane closed the same defect in the roster entry
 * and in the minted local agent id; SEVEN call sites then built the notice
 * label inline as `displayName ?? hostAgentId`, and on an import the
 * publication is a PEER'S, so `hostAgentId` is the name its operator uses
 * privately. The independent review found two of the three import-side sites;
 * sweeping for the coordinator's "fourth" found the third and `remove-imported`
 * on top of it. The label has one owner now and the callers hand it a
 * publication, which is what makes an eighth site impossible rather than
 * merely unlikely.
 */

import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { A2A_CONNECTIONS_PAGE_LABEL, A2A_CONNECTIONS_TAB_LABELS } from "../contract.js";
import { A2A_NEUTRAL_SHARE_NAME } from "../profile/share-profile.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { a2aPairingNoticeAgentLabel, a2aPairingNoticeTextForTests, type A2aPairingNotice } from "./notices.js";

const HOSTS_OWN_ID = "internal-research-bot";

function publication(overrides?: Partial<A2aPublishedAgent>): A2aPublishedAgent {
  return {
    publicationId: "pub-1",
    hostPeerId: "peer-1",
    hostAgentId: HOSTS_OWN_ID,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

function notice(over: Partial<A2aPairingNotice> & Pick<A2aPairingNotice, "direction">): A2aPairingNotice {
  return {
    kind: "approved",
    grantId: "grant-1",
    peerLabel: "acme",
    publication: publication(),
    ...over,
  } as A2aPairingNotice;
}

describe("the agent label on a pairing notice", () => {
  it("never names the host's own id on an IMPORT, whatever the kind", () => {
    // The defect, on every door it had. An import-side publication belongs to
    // somebody else and its `hostAgentId` is their private word for it.
    for (const kind of ["requested", "approved", "revoked"] as const) {
      const base = kind === "requested" ? { kind, requestId: "req-1" as const } : { kind, grantId: "grant-1" as const };
      const label = a2aPairingNoticeAgentLabel(notice({ ...base, direction: "import" } as never));
      expect(label, kind).toBe(A2A_NEUTRAL_SHARE_NAME);
      expect(label, kind).not.toContain(HOSTS_OWN_ID);
    }
  });

  it("uses the SHARE name on an import when the card was fetched", () => {
    // The control: the neutral word is a fallback, not a blanket replacement,
    // so a fetched profile is what a person actually sees.
    expect(
      a2aPairingNoticeAgentLabel(notice({ direction: "import", publication: publication({ displayName: "Rae" }) })),
    ).toBe("Rae");
  });

  it("keeps OUR own agent id on an EXPORT only when the agent has no name at all", () => {
    // The rule is about whose agent it is, not about the field. On an export
    // the publication is ours and it is shown to our own operator, so our own
    // id is safe, and better than a neutral word when nothing names the agent.
    expect(
      a2aPairingNoticeAgentLabel(
        notice({ direction: "export", publication: publication({ hostAgentId: "researcher" }) }),
      ),
    ).toBe("researcher");
    expect(
      a2aPairingNoticeAgentLabel(
        notice({ direction: "export", publication: publication({ hostAgentId: "researcher" }) }),
        { agents: { list: [{ id: "researcher" }] } } as PlayerOneConfig,
      ),
    ).toBe("researcher");
  });

  it("names OUR agent on an EXPORT as the agent list does, before the share's name", () => {
    // Operator, 2026-09-23: a row that said "eira" was an agent the roster
    // calls something else. The roster's order: identity.name, then name.
    const ours = publication({ hostAgentId: "eira", displayName: "Testy" });
    const cfg = (entry: Record<string, unknown>) =>
      ({ agents: { list: [{ id: "eira", ...entry }] } }) as PlayerOneConfig;
    expect(
      a2aPairingNoticeAgentLabel(
        notice({ direction: "export", publication: ours }),
        cfg({ name: "Eira", identity: { name: "Eira Lund" } }),
      ),
    ).toBe("Eira Lund");
    expect(a2aPairingNoticeAgentLabel(notice({ direction: "export", publication: ours }), cfg({ name: "Eira" }))).toBe(
      "Eira",
    );
    // No configured name: the share's name, then (above) the id.
    expect(a2aPairingNoticeAgentLabel(notice({ direction: "export", publication: ours }), cfg({}))).toBe("Testy");
    // And the sentence carries it.
    expect(
      a2aPairingNoticeTextForTests(
        notice({ direction: "export", publication: ours }),
        cfg({ identity: { name: "Eira Lund" } }),
      ),
    ).toBe("acme can now use Eira Lund.");
  });

  it("never looks a PEER'S agent up in our config, even when the ids collide", () => {
    const theirs = publication({ hostAgentId: "eira", displayName: "Planner" });
    const cfg = { agents: { list: [{ id: "eira", name: "Our Eira" }] } } as PlayerOneConfig;
    expect(a2aPairingNoticeAgentLabel(notice({ direction: "import", publication: theirs }), cfg)).toBe("Planner");
    expect(
      a2aPairingNoticeAgentLabel(
        notice({ direction: "import", publication: publication({ hostAgentId: "eira" }) }),
        cfg,
      ),
    ).toBe(A2A_NEUTRAL_SHARE_NAME);
  });

  it("falls back to the neutral word when the chain behind a grant has gone", () => {
    // `revoke.ts` and `remove-imported.ts` can both reach a grant whose
    // publication row no longer resolves. A null publication must not become
    // the string "undefined" in somebody's transcript.
    expect(a2aPairingNoticeAgentLabel(notice({ direction: "import", publication: null }))).toBe(A2A_NEUTRAL_SHARE_NAME);
    expect(a2aPairingNoticeAgentLabel(notice({ direction: "export", publication: null }))).toBe(A2A_NEUTRAL_SHARE_NAME);
  });

  it("does not let a blank authored name through as a name", () => {
    expect(
      a2aPairingNoticeAgentLabel(notice({ direction: "import", publication: publication({ displayName: "   " }) })),
    ).toBe(A2A_NEUTRAL_SHARE_NAME);
  });
});

describe("where a pairing notice sends a person", () => {
  it("names the tab that holds the thing, by the page's own label, and no address", () => {
    const asked = a2aPairingNoticeTextForTests(
      notice({ kind: "requested", requestId: "req-1", direction: "export" } as never),
    );
    // The owner enters the code under Requests. The card beside the sentence
    // carries the real link, so the words a person reads carry no bare path and
    // no origin of this instance.
    expect(asked).toContain(`${A2A_CONNECTIONS_PAGE_LABEL} > ${A2A_CONNECTIONS_TAB_LABELS.requests}`);
    const made = a2aPairingNoticeTextForTests(
      notice({ kind: "requested", requestId: "req-1", direction: "import" } as never),
    );
    // The code a request this instance made is under Pairing since the fold.
    expect(made).toContain(`${A2A_CONNECTIONS_PAGE_LABEL} > ${A2A_CONNECTIONS_TAB_LABELS.pairing}`);
    // And the other person's step is said to be on THEIR Player One.
    expect(made).toMatch(/on their own Player One/);
    const opened = a2aPairingNoticeTextForTests(
      notice({ kind: "approved", grantId: "grant-1", direction: "export", grantee: "open" } as never),
    );
    // A public link is a share of kind agent, listed under Shared by you.
    expect(opened).toContain(`${A2A_CONNECTIONS_PAGE_LABEL} > ${A2A_CONNECTIONS_TAB_LABELS.sharedByYou}`);
    for (const said of [asked, made, opened]) {
      expect(said).not.toMatch(/\/admin\//);
      expect(said).not.toMatch(/https?:\/\//);
    }
  });
});
