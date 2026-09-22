import { describe, expect, it } from "vitest";
import {
  A2A_DISPLAY_NAME_MAX_CHARS,
  A2A_EASY_METADATA_KEY,
  A2A_EASY_WIRE_MIN_READABLE_VERSION,
  A2A_EASY_WIRE_VERSION,
  readEasyWireEnvelope,
  requireReadableEasyWireEnvelope,
  resolveA2aWireAuthor,
  writeEasyWireEnvelope,
} from "./envelope.js";

/**
 * The versioned envelope, and what happens when a build cannot read one.
 *
 * The case that BITES is `never invents a human`. Two Easy instances upgrade
 * independently, so a peer will one day send an envelope this build does not
 * understand, and the tempting reading of a half-parsed author block is a name
 * nobody vouched for rendered on the left of somebody's chat. Attribution
 * degrades to the published agent; anything whose meaning changes behaviour
 * refuses instead of degrading.
 */

const CURRENT = {
  [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION, author: { kind: "human", displayName: "Dana" } },
};

describe("the Easy A2A wire envelope", () => {
  // THE ONE THAT BITES.
  it("never invents a human", () => {
    const cases = [
      undefined,
      {},
      { [A2A_EASY_METADATA_KEY]: "nonsense" },
      { [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION } },
      { [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION, author: { kind: "operator", displayName: "Dana" } } },
      { [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION, author: { kind: "human", displayName: "  " } } },
      { [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION + 1, author: { kind: "human", displayName: "Dana" } } },
      {
        [A2A_EASY_METADATA_KEY]: {
          v: A2A_EASY_WIRE_MIN_READABLE_VERSION - 1,
          author: { kind: "human", displayName: "Dana" },
        },
      },
    ];
    for (const metadata of cases) {
      expect(resolveA2aWireAuthor(readEasyWireEnvelope(metadata), "Rae")).toEqual({
        kind: "agent",
        displayName: "Rae",
      });
    }
  });

  it("round trips what this build emits", () => {
    const bag = writeEasyWireEnvelope({ author: { kind: "human", displayName: "Dana" }, contextId: "ctx-1" });
    const read = readEasyWireEnvelope(bag);
    expect(read).toEqual({
      ok: true,
      envelope: { version: A2A_EASY_WIRE_VERSION, author: { kind: "human", displayName: "Dana" }, contextId: "ctx-1" },
    });
    expect(resolveA2aWireAuthor(read, "Rae")).toEqual({ kind: "human", displayName: "Dana" });
  });

  it("writes exactly one key, so the whole envelope is versioned together", () => {
    expect(Object.keys(writeEasyWireEnvelope({ author: { kind: "agent", displayName: "Rae" } }))).toEqual([
      A2A_EASY_METADATA_KEY,
    ]);
  });

  it("tells absent, malformed and too-new apart", () => {
    expect(readEasyWireEnvelope({})).toEqual({ ok: false, reason: "absent" });
    expect(readEasyWireEnvelope({ [A2A_EASY_METADATA_KEY]: { author: {} } })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      readEasyWireEnvelope({ [A2A_EASY_METADATA_KEY]: { v: 99, author: { kind: "agent", displayName: "Rae" } } }),
    ).toEqual({ ok: false, reason: "unsupported_version", observedVersion: 99 });
  });

  it("refuses rather than degrades when understanding it is the point", () => {
    const tooNew = requireReadableEasyWireEnvelope(
      readEasyWireEnvelope({ [A2A_EASY_METADATA_KEY]: { v: 99, author: { kind: "agent", displayName: "Rae" } } }),
    );
    expect(tooNew).toMatchObject({ ok: false, reason: "wire_version_unsupported" });
    expect(tooNew.ok ? "" : tooNew.detail).toContain("99");
    expect(requireReadableEasyWireEnvelope(readEasyWireEnvelope(CURRENT)).ok).toBe(true);
  });

  it("gives each way of not understanding its own token", () => {
    expect(requireReadableEasyWireEnvelope(readEasyWireEnvelope({}))).toMatchObject({
      reason: "wire_envelope_absent",
    });
    expect(
      requireReadableEasyWireEnvelope(readEasyWireEnvelope({ [A2A_EASY_METADATA_KEY]: { author: {} } })),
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
      readEasyWireEnvelope({
        [A2A_EASY_METADATA_KEY]: { v: A2A_EASY_WIRE_VERSION, author: { kind: "human", displayName } },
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
});
