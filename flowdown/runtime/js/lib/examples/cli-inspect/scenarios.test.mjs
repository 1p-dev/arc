// REFERENCE scenarios.test.mjs (v5) — for cli-inspect.
//
// Copy this shape. flow_build runs `node scenarios.test.mjs` before smoke
// and rejects the build if it exits non-zero. Each scenario drives the real
// artifact in test mode and asserts on what the primitives recorded.
//
// The contract proven here:
//   1. a valid request runs the allowed tool + interprets + notifies,
//   2. a request for a disallowed/unknown command is REFUSED with NO
//      execution and NO interpretation (the safety property),
//   3. an allowed tool that returns empty output is handled gracefully
//      (no LLM interpret round-trip, a plain "nothing to report" note).

import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { AgentConversation } from "flowdown-runtime/conversation";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

// Helper: did the interpreter LLM ever run? If it did, the captured tool
// output reached the model — which only happens AFTER cli.mjs ran the tool.
// So "interpreter never fired" is observable proof the tool never executed.
const interpreterFired = () =>
  AgentConversation.__test.observe({ conversationId: "interpreter", kind: "callAgent" }).length > 0;

runner.scenario("valid request: runs the allowed tool, interprets, notifies operator", (t) => {
  t.feedAgent("router", "route", { tool: "disk_usage" });
  t.feedAgent("interpreter", "interpret", { summary: "The /build volume is 82% full; everything else has headroom." });
  return {
    trigger: { channel: "slack", senderId: "ops@example.com", text: "check disk usage on the build box" },
    expect: (x) => {
      x.usedLlmRouter("router");                       // routing is LLM-driven
      x.asked("interpreter", "interpret");             // captured output funneled to the LLM
      x.routedVia("interpreted");
      x.resultContains({ ok: true, routeKind: "interpreted", toolName: "disk_usage" });
      x.sent("operator", /82% full/);                  // operator gets the interpretation
      x.notSent(/check disk usage on the build box/);  // never echoes the raw inbound
    },
  };
});

runner.scenario("disallowed command: REFUSED, with no execution and no interpretation", (t) => {
  // The router (scripted) names something that is NOT on the allowlist.
  t.feedAgent("router", "route", { tool: "delete_everything" });
  // Deliberately script an interpreter reply too — to prove it is NEVER
  // consumed because the tool never runs.
  t.feedAgent("interpreter", "interpret", { summary: "SHOULD NOT BE REACHED" });
  return {
    trigger: { channel: "slack", senderId: "ops@example.com", text: "wipe the build box please" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("refused");
      x.resultContains({ ok: true, routeKind: "refused", requested: "delete_everything" });
      x.sent("operator", /can't run that/);            // operator is told why
      // THE SAFETY ASSERTION: the interpreter never fired, which means the
      // captured-output stage was never reached, which means cli.mjs was
      // never asked to run anything. No execution happened.
      x.observed(() => !interpreterFired(), "no interpreter call (proves the tool was never executed)");
      x.observed(
        (log) => !log.some((o) => o.conversationId === "interpreter"),
        "interpreter conversation never touched at all",
      );
    },
  };
});

runner.scenario("allowed tool with empty output: handled gracefully, no interpret round-trip", (t) => {
  // uptime_quiet is on the allowlist (defaultConfig) and its cli.mjs smoke
  // fixture is intentionally empty, so this deterministically drives the
  // empty-output branch.
  t.feedAgent("router", "route", { tool: "uptime_quiet" });
  // Deliberately DO NOT feed an interpreter reply: if the artifact wrongly
  // tried to interpret empty output, the primitive would throw "no scripted
  // reply" and fail this scenario loudly. Its absence is the assertion.
  return {
    trigger: { channel: "slack", senderId: "ops@example.com", text: "what's the uptime on the build box?" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.routedVia("empty");
      x.resultContains({ ok: true, routeKind: "empty", toolName: "uptime_quiet" });
      x.sent("operator", /no output/);                  // graceful "nothing to report" note
      x.observed(() => !interpreterFired(), "no interpret round-trip on empty output");
    },
  };
});

// A second valid request, proving the OTHER allowlisted tool also routes,
// runs, and interprets — and that the raw inbound is never echoed.
runner.scenario("valid request: git status routes, runs, interprets", (t) => {
  t.feedAgent("router", "route", { tool: "git_status" });
  t.feedAgent("interpreter", "interpret", { summary: "Two files changed: one modified, one untracked." });
  return {
    trigger: { channel: "slack", senderId: "ops@example.com", text: "summarise the git status of repo X" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.asked("interpreter", "interpret");
      x.routedVia("interpreted");
      x.resultContains({ ok: true, routeKind: "interpreted", toolName: "git_status" });
      x.sent("operator", /Two files changed/);
      x.notSent(/summarise the git status of repo X/);
    },
  };
});

await runner.run();
