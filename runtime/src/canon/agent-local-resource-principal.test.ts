import { describe, expect, it } from "vitest";
import {
  AGENT_LOCAL_RESOURCE_PRINCIPALS,
  isActiveSandboxMode,
  isAgentLocalResourcePrincipal,
  LOCAL_RESOURCE_PRINCIPAL_DENIAL,
  principalGrantsLocalResources,
  principalIsJailed,
  resolveAgentLocalResourcePrincipalFromEntry,
} from "./agent-local-resource-principal.js";

/**
 * The derivation, entry by entry.
 *
 * The behaviour of the two predicates this replaces is pinned where they were:
 * `sandbox-classifier-one-owner.test.ts` for the sandbox block's value rules,
 * and `canon/agent-execution-kind.test.ts` for the kinds. What is here is what
 * only the combination can get wrong -- above all the ORDER, because a remote
 * agent with a sandbox block must not read as jailed-but-local.
 */

describe("the local resource principal of one entry", () => {
  it("gives a plain local agent the full surface", () => {
    expect(resolveAgentLocalResourcePrincipalFromEntry({})).toBe("local");
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "embedded" } })).toBe("local");
    expect(resolveAgentLocalResourcePrincipalFromEntry({ sandbox: { mode: "off" } })).toBe("local");
  });

  it("gives an ACP agent the full surface: it runs HERE", () => {
    // The CLI is somebody else's, the machine is ours.
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "acp" } })).toBe("local");
  });

  it("jails an agent with an active sandbox block and leaves missing-mode blocks local", () => {
    expect(resolveAgentLocalResourcePrincipalFromEntry({ sandbox: { mode: "all" } })).toBe("sandboxed");
    expect(resolveAgentLocalResourcePrincipalFromEntry({ sandbox: {} })).toBe("local");
    expect(
      resolveAgentLocalResourcePrincipalFromEntry({
        sandbox: { backend: "ssh", ssh: { target: "oc-test@localhost:22" } },
      }),
    ).toBe("local");
  });

  it("gives an imported agent nothing, whatever its sandbox block says", () => {
    // The order is the point: kind first. A remote agent carrying
    // `sandbox: {mode: "off"}` must never read as a full local one.
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "a2a" } })).toBe("none");
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "a2a" }, sandbox: { mode: "off" } })).toBe(
      "none",
    );
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "a2a" }, sandbox: { mode: "all" } })).toBe(
      "none",
    );
  });

  it("gives an unrecognised execution kind nothing", () => {
    // Fails closed. A boundary that allows a value it did not understand is the
    // defect the vocabulary exists to prevent.
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: "quantum" } })).toBe("none");
    expect(resolveAgentLocalResourcePrincipalFromEntry({ runtime: { type: 7 } })).toBe("none");
  });

  it("answers `local` for an entry that is not there", () => {
    // What the two predicates it replaces both answered, and what a files-only
    // registration is. The alternative denies every resource to every id the
    // moment a config read comes back short.
    expect(resolveAgentLocalResourcePrincipalFromEntry(undefined)).toBe("local");
    expect(resolveAgentLocalResourcePrincipalFromEntry(null)).toBe("local");
  });
});

describe("the vocabulary", () => {
  it("has exactly three answers and recognises them", () => {
    expect([...AGENT_LOCAL_RESOURCE_PRINCIPALS]).toEqual(["local", "sandboxed", "none"]);
    for (const principal of AGENT_LOCAL_RESOURCE_PRINCIPALS) {
      expect(isAgentLocalResourcePrincipal(principal)).toBe(true);
    }
    expect(isAgentLocalResourcePrincipal("jailed")).toBe(false);
    expect(isAgentLocalResourcePrincipal(undefined)).toBe(false);
  });

  it("reads the two questions a call site actually asks", () => {
    expect(principalGrantsLocalResources("local")).toBe(true);
    expect(principalGrantsLocalResources("sandboxed")).toBe(true);
    expect(principalGrantsLocalResources("none")).toBe(false);
    expect(principalIsJailed("sandboxed")).toBe(true);
    expect(principalIsJailed("local")).toBe(false);
    expect(principalIsJailed("none")).toBe(false);
  });

  it("keeps the refusal token it was minted with", () => {
    // On the wire and in the Connections page's vocabulary. Renaming the
    // constant is free; renaming the STRING is a breaking change.
    expect(LOCAL_RESOURCE_PRINCIPAL_DENIAL).toBe("imported_agent_no_local_resources");
  });

  it("still classifies a sandbox block the way its own owner did", () => {
    // The classifier moved here; its full value table is pinned in
    // `agents/sandbox/sandbox-classifier-one-owner.test.ts`.
    expect(isActiveSandboxMode({ mode: "off" })).toBe(false);
    expect(isActiveSandboxMode({})).toBe(false);
    expect(isActiveSandboxMode({ mode: "all" })).toBe(true);
  });
});
