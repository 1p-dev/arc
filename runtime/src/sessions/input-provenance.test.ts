import { describe, expect, it } from "vitest";
import {
  INPUT_PROVENANCE_KIND_VALUES,
  hasInterSessionUserProvenance,
  inputProvenanceAllowsCommands,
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

describe("whose text may be a command (#773)", () => {
  it("is nobody's on the far side of an instance or a harness key", () => {
    expect(inputProvenanceAllowsCommands(REMOTE)).toBe(false);
    expect(inputProvenanceAllowsCommands({ ...REMOTE, sourceChannel: "mcp", sourceTool: "easy-mcp" })).toBe(false);
  });

  it("stays the operator's, including the owner writing privately in a hosted chat", () => {
    expect(inputProvenanceAllowsCommands(undefined)).toBe(true);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "webchat" })).toBe(true);
    expect(
      inputProvenanceAllowsCommands({
        kind: "external_user",
        sourceChannel: "webchat",
        localAuthor: { kind: "owner" },
      }),
    ).toBe(true);
  });

  // #772: an app on the OpenAI-compatible endpoints is named, not a peer. The
  // endpoints keep their own rule (they never parse an inline directive), so the
  // predicate answers as it did for these rows before they had provenance.
  it("keeps today's answer for an app's turn on the API, which is not a peer", () => {
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "openai-http" })).toBe(true);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "openresponses-http" })).toBe(true);
  });

  // #770: a flow is platform input, not a peer: named as the flow's, it keeps
  // the answer it had when it defaulted to the operator's.
  it("keeps today's answer for a flow's message, which is not a peer", () => {
    expect(
      inputProvenanceAllowsCommands({
        kind: "internal_system",
        sourceChannel: "flow",
        flow: { name: "Daily digest", runId: "run-7" },
      }),
    ).toBe(true);
  });
});
