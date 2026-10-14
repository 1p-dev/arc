import { describe, expect, it } from "vitest";
import { LEGACY_A2A_METADATA_KEY } from "../../canon/legacy-names.js";
import {
  A2A_AVATAR_PATH_MAX_CHARS,
  A2A_DISPLAY_NAME_MAX_CHARS,
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_MIN_READABLE_VERSION,
  A2A_PLAYER_ONE_WIRE_VERSION,
  A2A_SUBJECT_ID_MAX_CHARS,
  A2A_SUBJECT_ID_MIN_CHARS,
  readA2aWireSubjectId,
  readPlayerOneWireEnvelope,
  requireReadablePlayerOneWireEnvelope,
  resolveA2aWireAuthor,
  writePlayerOneWireEnvelope,
} from "./envelope.js";
import { readA2aWireTransferOffer } from "./transfer-offer.js";

/**
 * The versioned envelope, and what happens when a build cannot read one.
 *
 * The case that BITES is `never invents a human`. Two Player One instances upgrade
 * independently, so a peer will one day send an envelope this build does not
 * understand, and the tempting reading of a half-parsed author block is a name
 * nobody vouched for rendered on the left of somebody's chat. Attribution
 * degrades to the published agent; anything whose meaning changes behaviour
 * refuses instead of degrading.
 */

const CURRENT = {
  [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "human", displayName: "Dana" } },
};

describe("the Player One A2A wire envelope", () => {
  // THE ONE THAT BITES.
  it("never invents a human", () => {
    const cases = [
      undefined,
      {},
      { [A2A_PLAYER_ONE_METADATA_KEY]: "nonsense" },
      { [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION } },
      {
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind: "operator", displayName: "Dana" },
        },
      },
      {
        [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "human", displayName: "  " } },
      },
      {
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION + 1,
          author: { kind: "human", displayName: "Dana" },
        },
      },
      {
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_MIN_READABLE_VERSION - 1,
          author: { kind: "human", displayName: "Dana" },
        },
      },
    ];
    for (const metadata of cases) {
      expect(resolveA2aWireAuthor(readPlayerOneWireEnvelope(metadata), "Rae")).toEqual({
        kind: "agent",
        displayName: "Rae",
      });
    }
  });

  it("round trips what this build emits", () => {
    const bag = writePlayerOneWireEnvelope({ author: { kind: "human", displayName: "Dana" }, contextId: "ctx-1" });
    const read = readPlayerOneWireEnvelope(bag);
    expect(read).toEqual({
      ok: true,
      envelope: {
        version: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "human", displayName: "Dana" },
        contextId: "ctx-1",
      },
    });
    expect(resolveA2aWireAuthor(read, "Rae")).toEqual({ kind: "human", displayName: "Dana" });
  });

  it("reads an envelope a peer still on an older build wrote under the old key", () => {
    const old = { [LEGACY_A2A_METADATA_KEY]: CURRENT[A2A_PLAYER_ONE_METADATA_KEY] };
    expect(resolveA2aWireAuthor(readPlayerOneWireEnvelope(old), "Rae")).toEqual({ kind: "human", displayName: "Dana" });
    // An offer an older peer makes is read the same way.
    expect(
      readA2aWireTransferOffer({ [LEGACY_A2A_METADATA_KEY]: { transfer: { manifestUrl: "https://p.example/m" } } }),
    ).toEqual({
      manifestUrl: "https://p.example/m",
    });
    // This build's key wins when a bag carries both.
    const both = {
      ...old,
      [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "agent", displayName: "Rae" } },
    };
    expect(resolveA2aWireAuthor(readPlayerOneWireEnvelope(both), "Rae")).toEqual({ kind: "agent", displayName: "Rae" });
  });

  it("writes exactly one key, so the whole envelope is versioned together", () => {
    expect(Object.keys(writePlayerOneWireEnvelope({ author: { kind: "agent", displayName: "Rae" } }))).toEqual([
      A2A_PLAYER_ONE_METADATA_KEY,
    ]);
  });

  it("tells absent, malformed and too-new apart", () => {
    expect(readPlayerOneWireEnvelope({})).toEqual({ ok: false, reason: "absent" });
    expect(readPlayerOneWireEnvelope({ [A2A_PLAYER_ONE_METADATA_KEY]: { author: {} } })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: { v: 99, author: { kind: "agent", displayName: "Rae" } },
      }),
    ).toEqual({ ok: false, reason: "unsupported_version", observedVersion: 99 });
  });

  it("refuses rather than degrades when understanding it is the point", () => {
    const tooNew = requireReadablePlayerOneWireEnvelope(
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: { v: 99, author: { kind: "agent", displayName: "Rae" } },
      }),
    );
    expect(tooNew).toMatchObject({ ok: false, reason: "wire_version_unsupported" });
    expect(tooNew.ok ? "" : tooNew.detail).toContain("99");
    expect(requireReadablePlayerOneWireEnvelope(readPlayerOneWireEnvelope(CURRENT)).ok).toBe(true);
  });

  it("gives each way of not understanding its own token", () => {
    expect(requireReadablePlayerOneWireEnvelope(readPlayerOneWireEnvelope({}))).toMatchObject({
      reason: "wire_envelope_absent",
    });
    expect(
      requireReadablePlayerOneWireEnvelope(
        readPlayerOneWireEnvelope({ [A2A_PLAYER_ONE_METADATA_KEY]: { author: {} } }),
      ),
    ).toMatchObject({ reason: "wire_envelope_malformed" });
  });

  /**
   * The label is the one peer-controlled string that becomes a rendered name
   * and, once the author reaches the model, model-visible text. An unbounded
   * one is somebody else's context window; a reordering one is a label that
   * renders as a different label; a newline in one ends the marker it sits in
   * and starts a line of its own.
   */
  it("refuses a label that is not a name rather than repairing it into one", () => {
    const withName = (displayName: unknown) =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "human", displayName } },
      });

    expect(withName("Dana").ok).toBe(true);
    expect(withName("  Dana  ")).toMatchObject({ ok: true, envelope: { author: { displayName: "Dana" } } });
    // Length, in code points, so an astral name is not cut to half the length
    // of a Latin one.
    expect(withName("x".repeat(A2A_DISPLAY_NAME_MAX_CHARS)).ok).toBe(true);
    expect(withName("x".repeat(A2A_DISPLAY_NAME_MAX_CHARS + 1))).toMatchObject({ ok: false, reason: "malformed" });
    expect(withName("\u{1F600}".repeat(A2A_DISPLAY_NAME_MAX_CHARS)).ok).toBe(true);
    // Control characters, including the newline that would break the marker.
    expect(withName("Da\nna")).toMatchObject({ ok: false, reason: "malformed" });
    expect(withName("Da\u0000na")).toMatchObject({ ok: false, reason: "malformed" });
    // Bidirectional overrides, isolates and marks.
    for (const spoof of ["\u202E", "\u202A", "\u2066", "\u200F", "\u061C"]) {
      expect(withName(`Dana${spoof}`)).toMatchObject({ ok: false, reason: "malformed" });
    }
    // An ordinary joined emoji name is a name.
    expect(withName("Dana \u{1F468}\u200D\u{1F4BB}").ok).toBe(true);
    // And a refused label degrades to the honest remote agent, never to an
    // invented person and never to the operator.
    expect(resolveA2aWireAuthor(withName("Da\nna"), "Rae")).toEqual({ kind: "agent", displayName: "Rae" });
  });

  /**
   * The picture path an agent's own instance serves its face at.
   *
   * It is joined to an origin this instance stored at pairing, so anything
   * that could name another host or climb out of the path is dropped. Dropped
   * rather than refused: who spoke matters more than what they look like, so a
   * bad path leaves the author standing without one.
   */
  it("keeps a speaker's plain picture path and drops any path that could leave it", () => {
    const withPath = (avatarPath: unknown, kind = "agent") =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind, displayName: "Rae", avatarPath },
        },
      });

    expect(withPath("/__avatars__/rae")).toMatchObject({
      ok: true,
      envelope: { author: { kind: "agent", displayName: "Rae", avatarPath: "/__avatars__/rae" } },
    });
    const refused = [
      "https://evil.example/x.png",
      "javascript:alert(1)",
      "//evil.example/x.png",
      "/__avatars__/../secrets",
      "/__avatars__/%2e%2e/secrets",
      "/__avatars__/./rae",
      "/__avatars__\\..\\x",
      "/__avatars__/rae?v=1",
      "/__avatars__/rae#top",
      "__avatars__/rae",
      `/${"a".repeat(A2A_AVATAR_PATH_MAX_CHARS)}`,
      42,
    ];
    for (const avatarPath of refused) {
      const read = withPath(avatarPath);
      expect(read, `a path that could leave the origin was kept: ${String(avatarPath)}`).toMatchObject({
        ok: true,
        envelope: { author: { kind: "agent", displayName: "Rae" } },
      });
      expect(read.ok && read.envelope.author.avatarPath).toBeFalsy();
    }
    // A person's picture travels too since 2026-09-23 (the operator's card),
    // under the same path rules.
    const person = withPath("/__avatars__/shared/contact-0123456789abcdef", "human");
    expect(person.ok && person.envelope.author.avatarPath).toBe("/__avatars__/shared/contact-0123456789abcdef");
    const climbing = withPath("/__avatars__/../secrets", "human");
    expect(climbing.ok && climbing.envelope.author.avatarPath).toBeFalsy();
    // And the writer carries it as it was given.
    const written = readPlayerOneWireEnvelope(
      writePlayerOneWireEnvelope({ author: { kind: "agent", displayName: "Rae", avatarPath: "/__avatars__/rae" } }),
    );
    expect(written.ok && written.envelope.author.avatarPath).toBe("/__avatars__/rae");
  });

  /**
   * Which picture the path serves, so the receiver replaces its copy when it
   * changes and fetches nothing while it does not. Meaningless without a path,
   * and a key the receiver compares, so a bad one is dropped, never repaired.
   */
  it("carries a picture version beside a path, and drops one with no path or of the wrong shape", () => {
    const VERSION = "Ab_c-0123456789defGHIJk";
    const withAuthor = (author: Record<string, unknown>) =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind: "agent", displayName: "Rae", ...author },
        },
      });

    expect(withAuthor({ avatarPath: "/__avatars__/rae", avatarVersion: VERSION })).toMatchObject({
      ok: true,
      envelope: { author: { avatarPath: "/__avatars__/rae", avatarVersion: VERSION } },
    });
    const noPath = withAuthor({ avatarVersion: VERSION });
    expect(noPath.ok && noPath.envelope.author).not.toHaveProperty("avatarVersion");
    for (const bad of ["short", "has a space in it!", "a".repeat(65), "../../etc", 42]) {
      const read = withAuthor({ avatarPath: "/__avatars__/rae", avatarVersion: bad });
      expect(read.ok && read.envelope.author, `a bad version was kept: ${String(bad)}`).not.toHaveProperty(
        "avatarVersion",
      );
      expect(read.ok && read.envelope.author.avatarPath).toBe("/__avatars__/rae");
    }
    const written = readPlayerOneWireEnvelope(
      writePlayerOneWireEnvelope({
        author: { kind: "agent", displayName: "Rae", avatarPath: "/__avatars__/rae", avatarVersion: VERSION },
      }),
    );
    expect(written.ok && written.envelope.author.avatarVersion).toBe(VERSION);
  });

  /**
   * The sender's opaque id for a speaker, which the receiver keys the
   * speaker's contact by. A bad one is dropped and the author stands without
   * it, because who spoke matters more than how they are filed.
   */
  it("carries a speaker's subject id for a person or an agent and drops one that is not a key", () => {
    const subjectId = "a".repeat(10) + "B_c-9".repeat(4) + "z".repeat(13);
    const withSubject = (value: unknown, kind = "agent") =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind, displayName: "Rae", subjectId: value },
        },
      });

    expect(withSubject(subjectId)).toMatchObject({ ok: true, envelope: { author: { subjectId } } });
    expect(withSubject(subjectId, "human")).toMatchObject({
      ok: true,
      envelope: { author: { kind: "human", subjectId } },
    });

    const refused = [
      "short",
      "a".repeat(A2A_SUBJECT_ID_MIN_CHARS - 1),
      "a".repeat(A2A_SUBJECT_ID_MAX_CHARS + 1),
      `${"a".repeat(20)}/../x`,
      `${"a".repeat(20)} spaced`,
      `~agent.${"a".repeat(20)}`,
      42,
      null,
    ];
    for (const value of refused) {
      const read = withSubject(value);
      expect(read, `a subject id that is not a key was kept: ${String(value)}`).toMatchObject({
        ok: true,
        envelope: { author: { kind: "agent", displayName: "Rae" } },
      });
      expect(read.ok && "subjectId" in read.envelope.author).toBe(false);
      expect(readA2aWireSubjectId(value)).toBeUndefined();
    }

    // What this build writes, it reads back.
    const written = readPlayerOneWireEnvelope(
      writePlayerOneWireEnvelope({ author: { kind: "human", displayName: "Dana", subjectId } }),
    );
    expect(written.ok && written.envelope.author.subjectId).toBe(subjectId);
  });
});
