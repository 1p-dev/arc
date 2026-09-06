// Issue #386: exec host routing, and the contradictory config that had no route.
//
// The bug was not a single wrong branch -- both refusals were individually
// correct. It was that the pair formed a closed loop, so these tests assert the
// COMBINATIONS, not just each refusal in isolation. The loop-breaker case is
// "explicit sandbox host, no runtime, gateway requested": before the fix that
// answered `host not allowed`, which sent the caller straight back to the
// refusal it had just come from.

import { describe, expect, it } from "vitest";
import {
  elevatedNodeHostRefusal,
  nodeHostUnavailableRefusal,
  resolveExecHostRouting,
} from "./bash-tools.exec-host-routing.js";

describe("resolveExecHostRouting", () => {
  describe("#386: sandbox configured as policy, but no runtime for the session", () => {
    // The shape reported on tenant.example.com: tools.exec.host="sandbox" globally, and
    // a session that sandbox mode does not cover (mode "non-main" on the main
    // session, or "off" everywhere).
    const contradiction = {
      configuredHost: "sandbox",
      configuredHostIsExplicit: true,
      sandboxRuntimeAvailable: false,
      nodeHostPolicy: "allow",
    } as const;

    it("refuses a plain call as its own named condition, not a generic failure", () => {
      const decision = resolveExecHostRouting({ ...contradiction });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("no_execution_route");
      expect(decision.refusal.nextAction).toBe("escalate_to_operator");
      expect(decision.refusal.message).toContain("no supported execution route");
    });

    it("refuses a gateway request with the SAME condition, closing the retry loop", () => {
      // The defect. `host: "runtime"` used to answer `host_not_allowed`, whose
      // advice was to configure a host -- which lands back on the first refusal.
      const decision = resolveExecHostRouting({ ...contradiction, requestedHost: "gateway" });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("no_execution_route");
      expect(decision.refusal.code).not.toBe("host_not_allowed");
      expect(decision.refusal.nextAction).toBe("escalate_to_operator");
    });

    it("refuses a sandbox request with the same condition", () => {
      const decision = resolveExecHostRouting({ ...contradiction, requestedHost: "sandbox" });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("no_execution_route");
    });

    it("tells the caller plainly that retrying cannot help", () => {
      // This is what the coordinator needed and did not have: the job was
      // cancelled after three resume attempts against a condition no retry
      // could ever clear.
      const decision = resolveExecHostRouting({ ...contradiction });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.message).toContain("Retrying cannot succeed");
      expect(decision.refusal.message).toContain("nextAction: escalate_to_operator");
    });

    it("names operator-actionable config keys, since the agent cannot fix either half", () => {
      const decision = resolveExecHostRouting({ ...contradiction });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.message).toContain("agents.defaults.sandbox.mode");
      expect(decision.refusal.message).toContain("tools.exec.host");
    });

    it("keeps the long-standing phrases so existing callers still match", () => {
      const decision = resolveExecHostRouting({ ...contradiction });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.message).toMatch(/exec host=sandbox is configured/);
      expect(decision.refusal.message).toMatch(/sandbox runtime is unavailable/);
    });
  });

  describe("host_not_allowed names the host that must be set", () => {
    it("points at the REQUESTED host, not the one already refusing the call", () => {
      // The old message read "requested runtime; configure tools.exec.host=sandbox",
      // i.e. set the value that is already failing.
      //
      // This case used to be posed against an IMPLICIT sandbox default with no
      // runtime. That state refuses nothing now (see the asymmetry block below),
      // so the same assertion is posed against a real policy, which is what it
      // was always about.
      const decision = resolveExecHostRouting({
        requestedHost: "gateway",
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
      expect(decision.refusal.message).toContain('Set tools.exec.host="gateway"');
      expect(decision.refusal.message).not.toContain('Set tools.exec.host="sandbox"');
    });

    it("says where the refusing host came from, so a caller is not sent to a key nobody set", () => {
      const configured = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });
      expect(configured.kind).toBe("refuse");
      if (configured.kind !== "refuse") {
        return;
      }
      expect(configured.refusal.message).toContain("configured tools.exec.host=gateway");

      // A connected command forces the runtime host by design, with no
      // `tools.exec.host` behind it. Naming one would send the caller looking
      // for a key that is not in the config.
      const implicit = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "gateway",
        configuredHostIsExplicit: false,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });
      expect(implicit.kind).toBe("refuse");
      if (implicit.kind !== "refuse") {
        return;
      }
      expect(implicit.refusal.message).toContain("tools.exec.host is not set");
      expect(implicit.refusal.message).not.toContain("configured tools.exec.host=");
    });

    it("still refuses a sandbox request against an explicit gateway policy", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
      expect(decision.refusal.message).toContain('Set tools.exec.host="sandbox"');
    });
  });

  describe("explicitly requested sandbox fails closed", () => {
    it("refuses when the caller asked for isolation by name and none exists", () => {
      // Unchanged behaviour: never hand back a weaker host than the one asked for.
      const decision = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "sandbox",
        configuredHostIsExplicit: false,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("sandbox_runtime_unavailable");
      expect(decision.refusal.message).toMatch(/exec host=sandbox is configured/);
    });
  });

  describe("implicit sandbox default without a runtime", () => {
    it("runs, but says the command landed on the gateway host", () => {
      // Long-standing behaviour, deliberately unchanged. Previously silent: the
      // default intends sandbox and quietly degrades to the runtime host.
      const decision = resolveExecHostRouting({
        configuredHost: "sandbox",
        configuredHostIsExplicit: false,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("run");
      if (decision.kind !== "run") {
        return;
      }
      expect(decision.warning).toBeDefined();
      expect(decision.warning).toContain("gateway host");
    });
  });

  describe("routes that work carry no warning", () => {
    it("runs in the sandbox when a runtime exists", () => {
      const decision = resolveExecHostRouting({
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "sandbox" });
    });

    it("runs on an explicitly configured gateway host", () => {
      const decision = resolveExecHostRouting({
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "gateway" });
    });

    it("allows a request that matches the configured host", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "gateway",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "gateway" });
    });
  });

  describe("the node host has its own policy (tools.exec.nodeHost)", () => {
    // Found live on mai, 2026-09-06: a chat asked exec with host="node" and was
    // told `configured tools.exec.host=sandbox`, so the only way to run one
    // command on the user's own computer was to make node the default host for
    // every command. The node is not the instance's to withhold -- it is paired
    // by the user and gated by its own local access mode.

    it("routes an explicit node request under a configured sandbox host", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "node",
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "node" });
    });

    it("routes an explicit node request under a configured gateway host", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "node",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "node" });
    });

    it("is not blocked by the #386 sandbox contradiction", () => {
      // The contradiction is about this instance having no reachable host. The
      // user's computer is reachable, so a node request must not inherit it.
      const decision = resolveExecHostRouting({
        requestedHost: "node",
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      });

      expect(decision).toEqual({ kind: "run", host: "node" });
    });

    it("refuses under deny, naming nodeHost rather than the default host", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "node",
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "deny",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
      expect(decision.refusal.message).toContain('exec host not allowed (requested node; tools.exec.nodeHost="deny")');
      expect(decision.refusal.message).toContain('Set tools.exec.nodeHost="allow"');
      // Never the old advice: that moves EVERY command onto the user's computer.
      expect(decision.refusal.message).not.toContain('Set tools.exec.host="node"');
    });

    it("keeps node working under deny when node IS the configured host", () => {
      // deny restores the plain host rule and nothing more, so a config that
      // already ran everything on the node is untouched by the new key.
      const decision = resolveExecHostRouting({
        requestedHost: "node",
        configuredHost: "node",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "deny",
      });

      expect(decision).toEqual({ kind: "run", host: "node" });
    });

    it("leaves a gateway request refused under a configured sandbox host", () => {
      // The policy is about the node host only; gateway keeps the host rule.
      for (const nodeHostPolicy of ["allow", "deny"] as const) {
        const decision = resolveExecHostRouting({
          requestedHost: "gateway",
          configuredHost: "sandbox",
          configuredHostIsExplicit: false,
          sandboxRuntimeAvailable: true,
          nodeHostPolicy,
        });

        expect(decision.kind).toBe("refuse");
        if (decision.kind !== "refuse") {
          return;
        }
        expect(decision.refusal.code).toBe("host_not_allowed");
        expect(decision.refusal.message).toContain('Set tools.exec.host="gateway"');
      }
    });

    it("leaves calls that name no host unchanged under either policy", () => {
      for (const nodeHostPolicy of ["allow", "deny"] as const) {
        expect(
          resolveExecHostRouting({
            configuredHost: "sandbox",
            configuredHostIsExplicit: true,
            sandboxRuntimeAvailable: true,
            nodeHostPolicy,
          }),
        ).toEqual({ kind: "run", host: "sandbox" });

        const degraded = resolveExecHostRouting({
          configuredHost: "sandbox",
          configuredHostIsExplicit: false,
          sandboxRuntimeAvailable: false,
          nodeHostPolicy,
        });
        expect(degraded.kind).toBe("run");
        if (degraded.kind !== "run") {
          return;
        }
        expect(degraded.warning).toContain("gateway host");
      }
    });
  });

  // The 0.3.196 shakedown, finding N10. With no sandbox runtime and no
  // `tools.exec.host`, an exec that OMITTED host ran on the gateway host (with
  // the release's new warning), while one that asked for `host="gateway"` was
  // refused by the exec host policy gate -- against a policy that had never
  // been set, and with advice ("omit host to run on sandbox") that did not
  // describe what omitting it actually does. Both forms take the same decision
  // now, under each policy.
  describe("the implicit and the explicit form agree, under the same policy", () => {
    const noRuntimeNoPolicy = {
      configuredHost: "sandbox",
      configuredHostIsExplicit: false,
      sandboxRuntimeAvailable: false,
      nodeHostPolicy: "allow",
    } as const;

    it("no sandbox runtime, no policy: omitting host and asking for gateway both run, with the same warning", () => {
      const implicit = resolveExecHostRouting({ ...noRuntimeNoPolicy });
      const explicit = resolveExecHostRouting({ ...noRuntimeNoPolicy, requestedHost: "gateway" });

      expect(implicit.kind).toBe("run");
      expect(explicit.kind).toBe("run");
      if (implicit.kind !== "run" || explicit.kind !== "run") {
        return;
      }
      // The implicit form nominally resolves the sandbox host and degrades to
      // the runtime host underneath; the explicit form names that host. Both
      // execute, and the operator sees the same line either way.
      expect(explicit.host).toBe("gateway");
      expect(explicit.warning).toBe(implicit.warning);
      expect(explicit.warning).toContain("no sandbox runtime is available for this session");
    });

    it("no sandbox runtime, no policy: host=sandbox still fails closed", () => {
      // Unchanged, and the one asymmetry that is correct: a caller who asks for
      // isolation by name is never handed a weaker host instead.
      const decision = resolveExecHostRouting({ ...noRuntimeNoPolicy, requestedHost: "sandbox" });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("sandbox_runtime_unavailable");
    });

    it("the node host keeps its own policy in this state, either way", () => {
      // The exemption is scoped to the gateway host, which is where the
      // implicit fallback actually lands. `tools.exec.nodeHost` decides the
      // node, and a "deny" is a policy statement that must still refuse here
      // -- naming its own key, not the default host.
      const allowed = resolveExecHostRouting({ ...noRuntimeNoPolicy, requestedHost: "node" });
      expect(allowed).toEqual({ kind: "run", host: "node" });

      const denied = resolveExecHostRouting({
        ...noRuntimeNoPolicy,
        requestedHost: "node",
        nodeHostPolicy: "deny",
      });
      expect(denied.kind).toBe("refuse");
      if (denied.kind !== "refuse") {
        return;
      }
      expect(denied.refusal.code).toBe("host_not_allowed");
      expect(denied.refusal.message).toContain('tools.exec.nodeHost="deny"');
    });

    it("sandbox policy set, no runtime: both forms refuse with the same condition", () => {
      const policy = {
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
        nodeHostPolicy: "allow",
      } as const;
      const implicit = resolveExecHostRouting({ ...policy });
      const explicit = resolveExecHostRouting({ ...policy, requestedHost: "gateway" });

      expect(implicit.kind).toBe("refuse");
      expect(explicit.kind).toBe("refuse");
      if (implicit.kind !== "refuse" || explicit.kind !== "refuse") {
        return;
      }
      expect(explicit.refusal.code).toBe(implicit.refusal.code);
      expect(explicit.refusal.code).toBe("no_execution_route");
      expect(explicit.refusal.message).toContain("tools.exec.host");
    });

    it("a live sandbox is never downgraded by an unconfigured default", () => {
      // The guard on the change: with a runtime present, `sandbox` is a real
      // isolation boundary set by `agents.defaults.sandbox.mode`, so a request
      // for a weaker host is still refused even though `tools.exec.host` is
      // unset.
      const decision = resolveExecHostRouting({
        requestedHost: "gateway",
        configuredHost: "sandbox",
        configuredHostIsExplicit: false,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
    });

    it("CONTROL: an explicit gateway policy refuses a sandbox request either way round", () => {
      // Without this, the cases above would pass for a routing function that
      // had simply stopped refusing anything under an unset policy.
      const decision = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
        nodeHostPolicy: "allow",
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
      expect(decision.refusal.message).toContain("configured tools.exec.host=gateway");
    });
  });

  it("never answers a refusal with advice to set the host that is already configured", () => {
    // The property behind #386, asserted across the whole matrix rather than on
    // one branch: no refusal may tell the caller to configure the exact host
    // whose configuration produced the refusal.
    const hosts = ["sandbox", "gateway", "node"] as const;
    for (const configuredHost of hosts) {
      for (const requestedHost of [undefined, ...hosts]) {
        for (const configuredHostIsExplicit of [true, false]) {
          for (const sandboxRuntimeAvailable of [true, false]) {
            for (const nodeHostPolicy of ["allow", "deny"] as const) {
              const decision = resolveExecHostRouting({
                requestedHost,
                configuredHost,
                configuredHostIsExplicit,
                sandboxRuntimeAvailable,
                nodeHostPolicy,
              });
              if (decision.kind !== "refuse") {
                continue;
              }
              expect(decision.refusal.message).not.toContain(`Set tools.exec.host="${configuredHost}"`);
            }
          }
        }
      }
    }
  });
});

/**
 * The 0.3.197 shakedown's N4. `host: "node"` on an instance with no attached
 * computer produced an ordinary approval preamble reading `Host: gateway`,
 * naming no policy key and no missing node -- indistinguishable from a call
 * that never asked for the node at all. A caller asking for the user's own
 * computer must be told the computer is not there, and must never be given the
 * gateway instead without being told.
 */
describe("host=node when there is no computer to run it on", () => {
  it("names the policy that permitted it and says the gateway did not run it", () => {
    const refusal = nodeHostUnavailableRefusal({ configuredHost: "sandbox" });

    expect(refusal.code).toBe("node_unavailable");
    expect(refusal.requestedHost).toBe("node");
    expect(refusal.message).toContain("tools.exec.nodeHost");
    expect(refusal.message).toContain("node registry is empty");
    expect(refusal.message).toContain("did NOT run on the gateway host");
    // A missing computer is not something the agent can fix by retrying.
    expect(refusal.nextAction).toBe("escalate_to_operator");
    expect(refusal.message).toContain("nextAction: escalate_to_operator");
  });

  it("keeps the selector's own sentence when nodes are paired but none can serve", () => {
    const refusal = nodeHostUnavailableRefusal({
      configuredHost: "gateway",
      detail: 'exec host=node: no paired node matches "laptop".',
    });

    expect(refusal.message).toContain('no paired node matches "laptop"');
    expect(refusal.message).toContain("tools.exec.nodeHost");
    expect(refusal.message).not.toContain("node registry is empty");
  });

  it("does not advise the host that is already refusing, like every other refusal here", () => {
    for (const configuredHost of ["sandbox", "gateway", "node"] as const) {
      expect(nodeHostUnavailableRefusal({ configuredHost }).message).not.toContain(
        `Set tools.exec.host="${configuredHost}"`,
      );
    }
  });
});

describe("host=node with elevated", () => {
  it("refuses rather than taking the gateway silently", () => {
    const refusal = elevatedNodeHostRefusal({ configuredHost: "sandbox" });

    expect(refusal.code).toBe("host_not_allowed");
    expect(refusal.requestedHost).toBe("node");
    expect(refusal.message).toContain("elevated: true");
    expect(refusal.message).toContain("run on the gateway host by design");
    expect(refusal.message).toContain("Drop elevated");
    // Same #386 property: never advise setting the host that is refusing.
    expect(refusal.message).not.toContain('Set tools.exec.host="node"');
  });
});
