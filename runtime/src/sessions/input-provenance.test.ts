import { describe, expect, it } from "vitest";
import {
  INPUT_PROVENANCE_KIND_VALUES,
  hasInterSessionUserProvenance,
  isInterSessionInputProvenance,
  isRemotePeerInputProvenance,
  normalizeInputProvenance,
} from "./input-provenance.js";

/**
 * The fourth kind, and what it must NOT be mistaken for.
 *
 * The case that BITES is `is neither an external user nor another local
 * session`. `external_user` is the flag that suppresses owner-authority
 * inheritance and is also read as "a human typed this into the dashboard";
 * `inter_session` is read as "another LOCAL agent sent this". A remote peer is
 * neither, and reusing either kind would be correct for one reader by accident
 * and wrong for the rest.
 */

const REMOTE = {
  kind: "remote_peer",
  sourceChannel: "a2a",
  sourceTool: "a2a-adapter",
  continuationId: "grant-a:ctx-1",
} as const;

describe("input provenance", () => {
  // THE ONE THAT BITES.
  it("is neither an external user nor another local session", () => {
    expect(isRemotePeerInputProvenance(REMOTE)).toBe(true);
    expect(isInterSessionInputProvenance(REMOTE)).toBe(false);
    expect(hasInterSessionUserProvenance({ role: "user", provenance: REMOTE })).toBe(false);
    expect(normalizeInputProvenance(REMOTE)?.kind).not.toBe("external_user");
  });

  it("carries the grant and context through the existing optional fields", () => {
    expect(normalizeInputProvenance(REMOTE)).toEqual({
      kind: "remote_peer",
      originSessionId: undefined,
      sourceSessionKey: undefined,
      sourceChannel: "a2a",
      sourceTool: "a2a-adapter",
      continuationId: "grant-a:ctx-1",
    });
  });

  it("holds exactly four kinds, so a fifth is a deliberate change", () => {
    expect([...INPUT_PROVENANCE_KIND_VALUES]).toEqual([
      "external_user",
      "inter_session",
      "internal_system",
      "remote_peer",
    ]);
  });

  it("still refuses a kind it does not know", () => {
    expect(normalizeInputProvenance({ kind: "remote-peer" })).toBeUndefined();
    expect(isRemotePeerInputProvenance({ kind: "external_user" })).toBe(false);
  });
});
