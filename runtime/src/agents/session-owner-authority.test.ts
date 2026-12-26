import { describe, expect, it } from "vitest";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../gateway/method-scopes.js";
import {
  connectionCarriesOwnerAuthority,
  resolveSessionOwnerAuthority,
  senderIsRemotePeer,
  shouldStampSessionOwnerAuthority,
} from "./session-owner-authority.js";

/**
 * The 0.3.208 shakedown's first abnormality: `oc_cron` loaded and served three
 * calls in `agent:main:shakedown-208` between 08:51 and 08:53 and then answered
 * `owner_only` at 08:57 -- same session, same sender, no restart. The gate's
 * verdict changed because each ingress resolved it from the connection that
 * happened to carry the turn (planning/oc-cron-owner-only-flip.md).
 *
 * These pin the one resolver those ingresses now share.
 */
describe("resolveSessionOwnerAuthority", () => {
  it("pins the table: stamp, connection, neither", () => {
    const rows = [
      { stamp: true, scopes: [ADMIN_SCOPE], expected: { isOwner: true, source: "connection" } },
      { stamp: true, scopes: [WRITE_SCOPE], expected: { isOwner: true, source: "session-stamp" } },
      { stamp: true, scopes: [], expected: { isOwner: true, source: "session-stamp" } },
      { stamp: false, scopes: [ADMIN_SCOPE], expected: { isOwner: true, source: "connection" } },
      { stamp: false, scopes: [WRITE_SCOPE], expected: { isOwner: false, source: "none" } },
      { stamp: false, scopes: [], expected: { isOwner: false, source: "none" } },
      { stamp: undefined, scopes: [WRITE_SCOPE], expected: { isOwner: false, source: "none" } },
    ] as const;
    for (const row of rows) {
      expect(
        resolveSessionOwnerAuthority({
          sessionOwnerAuthority: row.stamp,
          connection: { scopes: row.scopes },
        }),
      ).toEqual(row.expected);
    }
  });

  it("admits the tenant's own owner verdict and a trusted run authority on the connection arm", () => {
    expect(resolveSessionOwnerAuthority({ connection: { senderIsOwner: true } })).toEqual({
      isOwner: true,
      source: "connection",
    });
    expect(resolveSessionOwnerAuthority({ connection: { trustedRunAuthority: true } })).toEqual({
      isOwner: true,
      source: "connection",
    });
    expect(connectionCarriesOwnerAuthority({ scopes: [WRITE_SCOPE], senderIsOwner: false })).toBe(false);
  });

  it("is never an owner turn when a trusted contact wrote the message, by any arm", () => {
    for (const connection of [{ scopes: [ADMIN_SCOPE] }, { senderIsOwner: true }, { trustedRunAuthority: true }]) {
      expect(
        resolveSessionOwnerAuthority({
          sessionOwnerAuthority: true,
          connection,
          senderProvenanceKind: "inter_session",
          senderOrigin: "trusted",
        }),
      ).toEqual({ isOwner: false, source: "none" });
    }
  });

  it("is never an owner turn merely because the connection has operator.write", () => {
    // Every internal re-entry and every backend caller holds this scope, so
    // admitting it would make owner authority a property of being inside the
    // platform rather than of the session.
    expect(connectionCarriesOwnerAuthority({ scopes: [WRITE_SCOPE, "operator.read"] })).toBe(false);
    expect(resolveSessionOwnerAuthority({ connection: { scopes: [WRITE_SCOPE, "operator.approvals"] } })).toEqual({
      isOwner: false,
      source: "none",
    });
  });

  it("suppresses the stamp for an ingress that declares an external sender", () => {
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
        senderIsExternalUser: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
    // The declaration says who sent the turn; it does not revoke an authority
    // the connection carries in its own right.
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [ADMIN_SCOPE] },
        senderIsExternalUser: true,
      }),
    ).toEqual({ isOwner: true, source: "connection" });
  });

  it("only the connection arm may mint the session's stamp", () => {
    // The security boundary: a write-scoped backend client cannot create an
    // owner session for itself to come back to.
    expect(
      shouldStampSessionOwnerAuthority(resolveSessionOwnerAuthority({ connection: { scopes: [WRITE_SCOPE] } })),
    ).toBe(false);
    expect(
      shouldStampSessionOwnerAuthority(
        resolveSessionOwnerAuthority({ sessionOwnerAuthority: true, connection: { scopes: [WRITE_SCOPE] } }),
      ),
    ).toBe(false);
    expect(
      shouldStampSessionOwnerAuthority(resolveSessionOwnerAuthority({ connection: { scopes: [ADMIN_SCOPE] } })),
    ).toBe(true);
  });
});

/**
 * The flip itself, in the two ingresses' own input shapes: one session, one
 * sender, a `chat.send` turn and then an internal re-entry through the `agent`
 * RPC. Before 0.3.209 the first resolved owner and the second did not -- chat.send
 * never read the stamp, and the RPC's inheritance was skipped because
 * `callGateway`'s backend connection defaults to `external_user` provenance.
 */
describe("the oc_cron owner-only flip", () => {
  /** chat.send: the internal channel, the connection's scopes, the session's stamp. */
  const chatSendTurn = (params: { stamp?: boolean; scopes: string[] }) =>
    resolveSessionOwnerAuthority({
      sessionOwnerAuthority: params.stamp,
      connection: { scopes: params.scopes, senderIsOwner: false },
    });

  /** An internal re-entry: `callGateway`'s backend client, write scope, no declared provenance. */
  const internalReEntryTurn = (params: { stamp?: boolean }) =>
    resolveSessionOwnerAuthority({
      sessionOwnerAuthority: params.stamp,
      connection: { scopes: [WRITE_SCOPE], trustedRunAuthority: false },
      senderIsExternalUser: false,
    });

  it("keeps one owner session an owner session across both ingresses", () => {
    // 08:51: the operator's own admin-scoped dashboard turn. It stamps.
    const first = chatSendTurn({ stamp: undefined, scopes: [ADMIN_SCOPE] });
    expect(first).toEqual({ isOwner: true, source: "connection" });
    expect(shouldStampSessionOwnerAuthority(first)).toBe(true);

    // 08:57: the same session and sender, reached on a connection without the
    // admin scope, and then re-entered by the platform. Both are owner turns.
    expect(chatSendTurn({ stamp: true, scopes: [WRITE_SCOPE] })).toEqual({
      isOwner: true,
      source: "session-stamp",
    });
    expect(internalReEntryTurn({ stamp: true })).toEqual({ isOwner: true, source: "session-stamp" });
  });

  it("refuses a non-owner session on both ingresses", () => {
    expect(chatSendTurn({ stamp: undefined, scopes: [WRITE_SCOPE] })).toEqual({ isOwner: false, source: "none" });
    expect(internalReEntryTurn({ stamp: undefined })).toEqual({ isOwner: false, source: "none" });
  });
});

/**
 * A remote peer's turn, which is the one sender no local fact can speak for.
 *
 * `remote_peer` is deliberately a fourth provenance kind and NOT
 * `external_user` (`sessions/input-provenance.ts`), and the resolver used to
 * suppress the session-stamp arm on `external_user` alone. So a peer's turn
 * into a session that had ever carried the stamp resolved `isOwner: true` and
 * was handed the owner-only tools, while three docstrings promised it could
 * not. The rule is flat now, and these are what hold it flat.
 */
describe("a remote peer is never the session owner", () => {
  it("refuses the session-stamp arm whatever the stamp says", () => {
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
        senderProvenanceKind: "remote_peer",
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });

  it("refuses the connection arm too, on every fact that arm reads", () => {
    for (const connection of [{ scopes: [ADMIN_SCOPE] }, { senderIsOwner: true }, { trustedRunAuthority: true }]) {
      expect(
        resolveSessionOwnerAuthority({
          sessionOwnerAuthority: true,
          connection,
          senderProvenanceKind: "remote_peer",
        }),
      ).toEqual({ isOwner: false, source: "none" });
    }
  });

  it("never mints the sticky stamp for a peer's turn", () => {
    const authority = resolveSessionOwnerAuthority({
      connection: { scopes: [ADMIN_SCOPE] },
      senderProvenanceKind: "remote_peer",
    });
    expect(shouldStampSessionOwnerAuthority(authority)).toBe(false);
  });

  it("leaves the other three kinds exactly as they were", () => {
    // The control. A rule that refused everything would pass the three cases
    // above and break every platform re-entry.
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
        senderProvenanceKind: "internal_system",
      }),
    ).toEqual({ isOwner: true, source: "session-stamp" });
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
        senderProvenanceKind: "inter_session",
      }),
    ).toEqual({ isOwner: true, source: "session-stamp" });
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
        senderProvenanceKind: "external_user",
        senderIsExternalUser: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });

  it("names the rule as a fact rather than a comparison in the resolver", () => {
    expect(senderIsRemotePeer("remote_peer")).toBe(true);
    for (const kind of ["external_user", "inter_session", "internal_system", undefined] as const) {
      expect(senderIsRemotePeer(kind)).toBe(false);
    }
  });
});

/**
 * The owner switch (private-repo/1p/plans/easy-mcp/PLAN.md, "Owner switch"): a coding
 * harness the operator connected over MCP is the owner, source `delegated`,
 * when the ingress looked its key up and found it live with `mcp.owner`. The
 * one arm before the remote-peer refusal, and the one pin that matters: an A2A
 * peer never passes it.
 */
describe("the owner switch for a harness", () => {
  it("makes a harness turn the owner, delegated, on the fact and on nothing else", () => {
    expect(
      resolveSessionOwnerAuthority({
        senderProvenanceKind: "remote_peer",
        senderSourceChannel: "mcp",
        mcpOwnerDelegationLive: true,
      }),
    ).toEqual({ isOwner: true, source: "delegated" });
    for (const live of [false, undefined]) {
      expect(
        resolveSessionOwnerAuthority({
          sessionOwnerAuthority: true,
          connection: { scopes: [ADMIN_SCOPE] },
          senderProvenanceKind: "remote_peer",
          senderSourceChannel: "mcp",
          mcpOwnerDelegationLive: live,
        }),
      ).toEqual({ isOwner: false, source: "none" });
    }
  });

  it("never makes an A2A peer the owner, whatever it is handed", () => {
    for (const senderSourceChannel of ["a2a", undefined, "webchat"]) {
      expect(
        resolveSessionOwnerAuthority({
          sessionOwnerAuthority: true,
          connection: { scopes: [ADMIN_SCOPE] },
          senderProvenanceKind: "remote_peer",
          senderSourceChannel,
          mcpOwnerDelegationLive: true,
        }),
      ).toEqual({ isOwner: false, source: "none" });
    }
  });

  it("is not the arm for anybody who is not a peer", () => {
    // The fact is only read on a remote_peer turn: an operator write turn with
    // the channel and the fact is the ordinary table.
    expect(
      resolveSessionOwnerAuthority({
        connection: { scopes: [WRITE_SCOPE] },
        senderProvenanceKind: "external_user",
        senderSourceChannel: "mcp",
        mcpOwnerDelegationLive: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });

  it("never stamps the session: the authority is the key's, and ends with it", () => {
    expect(shouldStampSessionOwnerAuthority({ isOwner: true, source: "delegated" })).toBe(false);
  });
});

describe("the owner's own message in a chat another instance opened (owner-turn)", () => {
  it("is the owner for its one turn, on the fact and on nothing else", () => {
    expect(resolveSessionOwnerAuthority({ ownerTurnAuthorized: true, senderIsExternalUser: true })).toEqual({
      isOwner: true,
      source: "owner-turn",
    });
    // THE CONTROL: the same message without the gateway's stamp is what it was.
    expect(resolveSessionOwnerAuthority({ senderIsExternalUser: true })).toEqual({ isOwner: false, source: "none" });
  });

  it("never mints the session's stamp, even on a connection that could", () => {
    const authority = resolveSessionOwnerAuthority({
      ownerTurnAuthorized: true,
      connection: { scopes: [ADMIN_SCOPE] },
    });
    expect(authority.source).toBe("owner-turn");
    expect(shouldStampSessionOwnerAuthority(authority)).toBe(false);
  });

  it("never makes a remote peer the owner, whatever it is handed", () => {
    expect(resolveSessionOwnerAuthority({ ownerTurnAuthorized: true, senderProvenanceKind: "remote_peer" })).toEqual({
      isOwner: false,
      source: "none",
    });
  });

  it("is not inherited: the next turn in that chat carries no stamp to inherit", () => {
    // A platform re-entry into the chat is owner only through the session's
    // stamp, and the owner's turn never minted one.
    expect(
      resolveSessionOwnerAuthority({ sessionOwnerAuthority: undefined, connection: { scopes: [WRITE_SCOPE] } }),
    ).toEqual({ isOwner: false, source: "none" });
  });

  it("does not apply a session stamp on hosted session keys", () => {
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: "agent:general:a2a:0123456789abcdef",
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: "AGENT:GENERAL:A2A:0123456789ABCDEF",
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        hostedChat: true,
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE] },
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });
});

describe("software platform caller (fromSoftware)", () => {
  it("never holds owner authority via scopes, trustedRunAuthority, ownerTurnAuthorized, or session-stamp", () => {
    expect(
      connectionCarriesOwnerAuthority({
        scopes: [ADMIN_SCOPE],
        senderIsOwner: true,
        trustedRunAuthority: true,
        ownerApp: true,
        fromSoftware: true,
      }),
    ).toBe(false);
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        ownerTurnAuthorized: true,
        connection: {
          scopes: [ADMIN_SCOPE],
          senderIsOwner: true,
          trustedRunAuthority: true,
          fromSoftware: true,
        },
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [WRITE_SCOPE], fromSoftware: true },
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });
});
