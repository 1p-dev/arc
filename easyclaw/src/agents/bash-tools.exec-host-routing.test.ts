// Issue #386: exec host routing, and the contradictory config that had no route.
//
// The bug was not a single wrong branch -- both refusals were individually
// correct. It was that the pair formed a closed loop, so these tests assert the
// COMBINATIONS, not just each refusal in isolation. The loop-breaker case is
// "explicit sandbox host, no runtime, gateway requested": before the fix that
// answered `host not allowed`, which sent the caller straight back to the
// refusal it had just come from.

import { describe, expect, it } from "vitest";
import { resolveExecHostRouting } from "./bash-tools.exec-host-routing.js";

describe("resolveExecHostRouting", () => {
  describe("#386: sandbox configured as policy, but no runtime for the session", () => {
    // The shape reported on tenant.example.com: tools.exec.host="sandbox" globally, and
    // a session that sandbox mode does not cover (mode "non-main" on the main
    // session, or "off" everywhere).
    const contradiction = {
      configuredHost: "sandbox",
      configuredHostIsExplicit: true,
      sandboxRuntimeAvailable: false,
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
      // The defect. `host: "gateway"` used to answer `host_not_allowed`, whose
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
      // The old message read "requested gateway; configure tools.exec.host=sandbox",
      // i.e. set the value that is already failing.
      const decision = resolveExecHostRouting({
        requestedHost: "gateway",
        configuredHost: "sandbox",
        configuredHostIsExplicit: false,
        sandboxRuntimeAvailable: false,
      });

      expect(decision.kind).toBe("refuse");
      if (decision.kind !== "refuse") {
        return;
      }
      expect(decision.refusal.code).toBe("host_not_allowed");
      expect(decision.refusal.message).toContain('Set tools.exec.host="gateway"');
      expect(decision.refusal.message).not.toContain('Set tools.exec.host="sandbox"');
    });

    it("still refuses a sandbox request against an explicit gateway policy", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "sandbox",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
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
    const implicitDefault = {
      configuredHost: "sandbox",
      configuredHostIsExplicit: false,
      sandboxRuntimeAvailable: false,
    } as const;

    it("runs, but says the command landed on the gateway host", () => {
      // Long-standing behaviour, deliberately unchanged. Previously silent: the
      // default intends sandbox and quietly degrades to the gateway host.
      const decision = resolveExecHostRouting({ ...implicitDefault });

      expect(decision.kind).toBe("run");
      if (decision.kind !== "run") {
        return;
      }
      expect(decision.warning).toBeDefined();
      expect(decision.warning).toContain("gateway host");
    });

    it("#389: resolves to the gateway host, so the gateway's boundaries apply", () => {
      // The defect. This returned host "sandbox" for a command that runs on the
      // gateway, and every downstream boundary is gated on `host === "gateway"`:
      // runtime-principal isolation, the allowlist and its approval gate, and
      // the environment sanitizer. Naming the wrong host skipped all of them,
      // on every instance with no explicit tools.exec.host -- the default.
      const decision = resolveExecHostRouting({ ...implicitDefault });

      expect(decision.kind).toBe("run");
      if (decision.kind !== "run") {
        return;
      }
      expect(decision.host).toBe("gateway");
      expect(decision.host).not.toBe("sandbox");
    });

    it("#389: still resolves to the gateway host when the sandbox is the agent default", () => {
      // Same decision via the other route into it: an agent-level default that
      // is not explicit config. The warning must survive either way, because it
      // is the only signal that the intended sandbox never applied.
      const decision = resolveExecHostRouting({
        ...implicitDefault,
        requestedHost: undefined,
      });

      expect(decision.kind).toBe("run");
      if (decision.kind !== "run") {
        return;
      }
      expect(decision.host).toBe("gateway");
      expect(decision.warning).toContain("no sandbox runtime is available");
    });
  });

  it("#389: never resolves to a run on the sandbox host without a sandbox runtime", () => {
    // The property behind #389, across the whole matrix: if the decision is to
    // RUN, the named host must be one the command can actually run on under its
    // own rules. A run on "sandbox" with no runtime is the state that silently
    // bypassed isolation, approvals and environment sanitization.
    const hosts = ["sandbox", "gateway", "node"] as const;
    for (const configuredHost of hosts) {
      for (const requestedHost of [undefined, ...hosts]) {
        for (const configuredHostIsExplicit of [true, false]) {
          const decision = resolveExecHostRouting({
            requestedHost,
            configuredHost,
            configuredHostIsExplicit,
            sandboxRuntimeAvailable: false,
          });
          if (decision.kind !== "run") {
            continue;
          }
          expect(decision.host).not.toBe("sandbox");
        }
      }
    }
  });

  describe("routes that work carry no warning", () => {
    it("runs in the sandbox when a runtime exists", () => {
      const decision = resolveExecHostRouting({
        configuredHost: "sandbox",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: true,
      });

      expect(decision).toEqual({ kind: "run", host: "sandbox" });
    });

    it("runs on an explicitly configured gateway host", () => {
      const decision = resolveExecHostRouting({
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
      });

      expect(decision).toEqual({ kind: "run", host: "gateway" });
    });

    it("allows a request that matches the configured host", () => {
      const decision = resolveExecHostRouting({
        requestedHost: "gateway",
        configuredHost: "gateway",
        configuredHostIsExplicit: true,
        sandboxRuntimeAvailable: false,
      });

      expect(decision).toEqual({ kind: "run", host: "gateway" });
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
            const decision = resolveExecHostRouting({
              requestedHost,
              configuredHost,
              configuredHostIsExplicit,
              sandboxRuntimeAvailable,
            });
            if (decision.kind !== "refuse") {
              continue;
            }
            expect(decision.refusal.message).not.toContain(
              `Set tools.exec.host="${configuredHost}"`,
            );
          }
        }
      }
    }
  });
});
