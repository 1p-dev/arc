import { describe, expect, it } from "vitest";
import {
  anyChannelNamesAccounts,
  findOrphanedAccountSessions,
  formatOrphanedAccountSessionsNote,
  parseDirectAccountSessionKey,
} from "./orphaned-account-sessions.js";

/**
 * #566. A hand-edited account rename orphans every conversation on that account
 * and nothing says so. The detection has to be quiet enough to be worth reading:
 * a report that fires on healthy instances is one nobody looks at twice, so the
 * negatives below matter as much as the positive.
 */
describe("parseDirectAccountSessionKey", () => {
  it("takes a direct key apart", () => {
    expect(parseDirectAccountSessionKey("agent:main:telegram:frank-mai:direct:12345")).toEqual({
      agentId: "main",
      channel: "telegram",
      accountId: "frank-mai",
      peerId: "12345",
    });
  });

  it("keeps colons that belong to the peer id", () => {
    // Matrix ids carry a colon, and a thread key appends one after the peer.
    expect(
      parseDirectAccountSessionKey("agent:main:matrix:acc1:direct:@user:server.example")?.peerId,
    ).toBe("@user:server.example");
    expect(
      parseDirectAccountSessionKey("agent:main:telegram:acc1:direct:12345:thread:7")?.accountId,
    ).toBe("acc1");
  });

  it("refuses a group key, whose 4th segment is a peer kind and not an account", () => {
    // `agent:<agent>:<channel>:<peerKind>:<peerId>` has NO account segment.
    // Reading it as one would report "group" as a missing account.
    for (const groupKey of [
      "agent:main:telegram:group:-100123",
      "agent:main:slack:channel:c0123",
      // The one that actually needs the `direct` marker to reject it: a group
      // peer id carrying a colon makes the key six segments long, so segment
      // COUNT cannot tell it from a direct key. Without the marker check this
      // reads account "group" and reports a live room as a missing account.
      "agent:main:matrix:group:!room:server.example",
      "agent:main:main",
      "agent:main",
      "",
    ]) {
      expect(parseDirectAccountSessionKey(groupKey), groupKey).toBeUndefined();
    }
  });

  it("refuses anything that is not an agent key", () => {
    for (const notAKey of [undefined, null, "telegram:acc1:direct:1", "agent::x:y:direct:z"]) {
      expect(parseDirectAccountSessionKey(notAKey), String(notAKey)).toBeUndefined();
    }
  });
});

describe("findOrphanedAccountSessions", () => {
  const renamed = {
    telegram: { accounts: { "frank-mai-telegram-test": { token: "x" } } },
  };

  it("reports a direct session whose account the channel no longer has", () => {
    const found = findOrphanedAccountSessions({
      channels: renamed,
      sessionKeys: ["agent:main:telegram:frank-mai-test:direct:12345"],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ channel: "telegram", accountId: "frank-mai-test" });
  });

  it("says nothing when the account is configured", () => {
    expect(
      findOrphanedAccountSessions({
        channels: renamed,
        sessionKeys: ["agent:main:telegram:frank-mai-telegram-test:direct:12345"],
      }),
    ).toEqual([]);
  });

  it("says nothing about a channel with no accounts map", () => {
    // The loudest false positive available: a single-account channel has no map
    // and every direct key on it carries the synthetic `default`, so a careless
    // comparison reports every conversation on the instance.
    expect(
      findOrphanedAccountSessions({
        channels: { telegram: { token: "x" } },
        sessionKeys: [
          "agent:main:telegram:default:direct:12345",
          "agent:main:telegram:anything:direct:12345",
        ],
      }),
    ).toEqual([]);
  });

  it("says nothing about the synthetic default account", () => {
    // `default` is what an unset account normalises to. Nobody chose it, so
    // nobody can have renamed away from it.
    expect(
      findOrphanedAccountSessions({
        channels: renamed,
        sessionKeys: ["agent:main:telegram:default:direct:12345"],
      }),
    ).toEqual([]);
  });

  it("says nothing when the whole channel is gone", () => {
    // Then everything on it is orphaned, and reporting per-account describes the
    // smaller half of a bigger event.
    expect(
      findOrphanedAccountSessions({
        channels: { slack: { accounts: { a: {} } } },
        sessionKeys: ["agent:main:telegram:frank-mai-test:direct:12345"],
      }),
    ).toEqual([]);
  });

  it("does not read a channel off the prototype chain", () => {
    // The channel name comes out of a session key, so it can be any string,
    // including one that names an inherited property. Without the own-property
    // check, a key naming channel `constructor` reaches `Object` and then reads
    // `accounts` up the chain, so a polluted prototype invents a configured
    // account list for a channel nobody configured.
    const polluted = Object.prototype as { accounts?: unknown };
    polluted.accounts = { evil: {} };
    try {
      expect(
        findOrphanedAccountSessions({
          channels: {},
          sessionKeys: ["agent:main:constructor:gone:direct:1"],
        }),
      ).toEqual([]);
    } finally {
      delete polluted.accounts;
    }
  });

  it("ignores group keys entirely", () => {
    expect(
      findOrphanedAccountSessions({
        channels: renamed,
        sessionKeys: ["agent:main:telegram:group:-100123", "agent:main:telegram:channel:c1"],
      }),
    ).toEqual([]);
  });

  it("reads an array-shaped accounts list as well as a record", () => {
    const asArray = { telegram: { accounts: [{ id: "kept" }] } };
    expect(
      findOrphanedAccountSessions({
        channels: asArray,
        sessionKeys: ["agent:main:telegram:kept:direct:1"],
      }),
    ).toEqual([]);
    expect(
      findOrphanedAccountSessions({
        channels: asArray,
        sessionKeys: ["agent:main:telegram:gone:direct:1"],
      }),
    ).toHaveLength(1);
  });

  it("survives a config that is missing or the wrong shape", () => {
    for (const channels of [undefined, null, "nope", 7]) {
      expect(
        findOrphanedAccountSessions({
          channels,
          sessionKeys: ["agent:main:telegram:gone:direct:1"],
        }),
        String(channels),
      ).toEqual([]);
    }
  });
});

describe("formatOrphanedAccountSessionsNote", () => {
  it("says nothing when there is nothing to say", () => {
    expect(formatOrphanedAccountSessionsNote([])).toBeUndefined();
  });

  it("agrees the verb with the count, including the singular", () => {
    // Seen on mai during #566's live check: "1 chat still reference account".
    // The count was pluralised and the verb was not, on the case an operator is
    // most likely to meet.
    const one = formatOrphanedAccountSessionsNote(
      findOrphanedAccountSessions({
        channels: { telegram: { accounts: { new: {} } } },
        sessionKeys: ["agent:main:telegram:old:direct:1"],
      }),
    );
    expect(one).toContain("1 chat still references account");
    expect(one).not.toContain("1 chat still reference account");
  });

  it("states the fact, the cost, the remedy and where the remedy stops working", () => {
    const note = formatOrphanedAccountSessionsNote(
      findOrphanedAccountSessions({
        channels: { telegram: { accounts: { new: {} } } },
        sessionKeys: [
          "agent:main:telegram:old:direct:1",
          "agent:main:telegram:old:direct:2",
        ],
      }),
    );
    expect(note).toContain("2 chats still reference");
    expect(note).toContain('"old"');
    expect(note).toContain("pin-delivery");
    // The timing caveat is the point: a rebuilt agent has already had its
    // sessions moved to Trash, so the remedy no longer applies.
    expect(note).toContain("Trash");
    // Fact, not fault: removing an account on purpose is legitimate.
    expect(note).toContain("on purpose");
  });
});

describe("anyChannelNamesAccounts", () => {
  it("is the cheap precondition that keeps a healthy instance off the disk", () => {
    // False here means the scan never opens a session store, which is the
    // common case: nothing is detectable without a configured accounts map.
    expect(anyChannelNamesAccounts({ telegram: { accounts: { a: {} } } })).toBe(true);
    expect(anyChannelNamesAccounts({ telegram: { accounts: [{ id: "a" }] } })).toBe(true);
    for (const none of [
      undefined,
      null,
      "nope",
      {},
      { telegram: { token: "x" } },
      { telegram: { accounts: {} } },
      { telegram: { accounts: [] } },
      { telegram: { accounts: "not-a-map" } },
    ]) {
      expect(anyChannelNamesAccounts(none), JSON.stringify(none)).toBe(false);
    }
  });
});
