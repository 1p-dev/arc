// Scenario runner -- the recorder layer of the v5 testing pattern.
//
// A flow's scenarios.test.mjs imports this, declares scenarios, and runs
// them. Each scenario fires a GIVEN event at the artifact (in test mode),
// then asserts on what the primitives recorded via their __test hooks.
//
// The runner doesn't know the artifact's internals -- it reads the
// primitives' observation log. That's what makes it bug-resistant: the
// hook is on the primitive, not on each artifact.
//
// Usage (in a flow's scenarios.test.mjs):
//
//   import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
//   import { main } from "./artifact.mjs";
//
//   const runner = new ScenarioRunner({ main });
//
//   runner.scenario("operator kicks off a campaign", (t) => {
//     t.feedHuman("router", "route", { kind: "start_campaign" });
//     t.feedHuman("operator", "confirm_details", { outcome: "confirmed", title: "Standup" });
//     return {
//       trigger: { channel: "email", senderId: "ops@example.com", text: "schedule a meeting" },
//       expect: (x) => {
//         x.asked("operator", "confirm_details");
//         x.notSent(/regex/);
//         x.routedVia("start_campaign");
//       },
//     };
//   });
//
//   await runner.run();  // exits non-zero if any scenario fails
//
// A direct-callable flow uses `direct` instead of `trigger`:
//
//   return {
//     direct: { customerId: "C-1" },
//     expect: (x) => {
//       const result = x.result; // throws if the artifact saved no result
//       x.resultContains({ ok: true });
//     },
//   };

process.env.FLOWDOWN_TEST_MODE = "1";

import { HumanConversation, AgentConversation, resetConversationTestState } from "./conversation.mjs";
import { resetStateTestStore } from "./state.mjs";

export class ScenarioRunner {
  /**
   * @param opts.main           the artifact's main(rt) function (or a fn that builds rt + runs)
   * @param opts.makeRt         optional: build a runtime from a trigger spec.
   *                            Defaults to a minimal mock sufficient for primitives.
   */
  constructor(opts = {}) {
    if (typeof opts.main !== "function") {
      throw new Error("ScenarioRunner requires opts.main (the artifact main function)");
    }
    this.main = opts.main;
    this.makeRt = opts.makeRt ?? defaultMakeRt;
    this.scenarios = [];
  }

  scenario(name, define) {
    if (typeof define !== "function") throw new Error(`scenario "${name}" needs a definition function`);
    this.scenarios.push({ name, define });
    return this;
  }

  async run() {
    let passed = 0;
    const failures = [];

    for (const sc of this.scenarios) {
      resetConversationTestState();
      resetStateTestStore();

      const feeds = new ScenarioFeeds();
      let spec;
      try {
        spec = sc.define(feeds);
      } catch (err) {
        failures.push({ name: sc.name, error: `scenario setup threw: ${err?.message ?? err}` });
        continue;
      }

      // A scenario is one or more WAKES against the SAME rt (state persists
      // across them, like a real flow). `wakes: [...]` is the general form;
      // `trigger: {...}` and `direct: {...}` are single-wake sugar.
      const wakes = Array.isArray(spec.wakes) && spec.wakes.length > 0
        ? spec.wakes
        : Object.hasOwn(spec, "direct")
          ? [{ reason: "direct", input: spec.direct ?? {} }]
          : [spec.trigger ?? {}];
      const rt = this.makeRt();
      let route = null;
      let threw = null;
      for (const wake of wakes) {
        applyEvent(rt, wake);
        try {
          route = await this.main(rt);
        } catch (err) {
          threw = err;
          break;
        }
      }
      if (threw && !spec.expectThrow) {
        failures.push({ name: sc.name, error: `artifact threw: ${threw?.message ?? threw}` });
        continue;
      }

      const x = new ScenarioAssertions({ route, rt });
      try {
        if (typeof spec.expect === "function") spec.expect(x);
        if (x._failures.length > 0) {
          failures.push({ name: sc.name, error: x._failures.join("; ") });
        } else {
          passed++;
        }
      } catch (err) {
        failures.push({ name: sc.name, error: `assertion threw: ${err?.message ?? err}` });
      }
    }

    const total = this.scenarios.length;
    if (failures.length === 0) {
      console.log(`\nSCENARIOS: ${passed}/${total} passed`);
      return { ok: true, passed, total };
    }
    console.error(`\nSCENARIOS: ${passed}/${total} passed, ${failures.length} FAILED`);
    for (const f of failures) console.error(`  ✗ ${f.name}: ${f.error}`);
    // Surface to the process so flow_build / node --test sees the failure.
    process.exitCode = 1;
    return { ok: false, passed, total, failures };
  }
}

// ---------------------------------------------------------------------------
// ScenarioFeeds -- what the scenario definition uses to script replies.
// ---------------------------------------------------------------------------

class ScenarioFeeds {
  feedHuman(conversationId, step, reply) {
    HumanConversation.__test.feed(conversationId, step, reply);
    return this;
  }
  feedAgent(conversationId, step, reply) {
    AgentConversation.__test.feed(conversationId, step, reply);
    return this;
  }
}

// ---------------------------------------------------------------------------
// ScenarioAssertions -- reads the primitives' observation log + the route.
// Each method records a failure string instead of throwing, so one scenario
// reports all its broken expectations at once.
// ---------------------------------------------------------------------------

class ScenarioAssertions {
  constructor({ route, rt }) {
    this.route = route;
    this.rt = rt;
    this._failures = [];
    // Both conversation classes write to ONE shared observation log, and
    // either class's observe() returns all of it. Read it once and split it by
    // kind: concatenating the two unfiltered reads listed every observation
    // twice, which doubled any count a scenario asserted over the log.
    this._all = HumanConversation.__test.observe();
    this._human = this._all.filter((o) => o.conversationKind === "human");
    this._agent = this._all.filter((o) => o.conversationKind === "agent");
  }

  _fail(msg) { this._failures.push(msg); }

  /** The captured flow result. Throws so custom assertions cannot inspect a missing result. */
  get result() {
    const result = this.rt?.__result;
    if (result == null) throw new Error("expected a result, none captured");
    return result;
  }

  /** An ask was fired on a conversation at a step. */
  asked(conversationId, step) {
    const hit = this._all.some((o) => (o.kind === "ask" || o.kind === "callAgent")
      && o.conversationId === conversationId && (step == null || o.step === step));
    if (!hit) this._fail(`expected ask on "${conversationId}"${step ? ` step "${step}"` : ""}, none recorded`);
    return this;
  }

  /** A message was sent (notify) on a conversation. */
  sent(conversationId, matcher) {
    const sends = this._human.filter((o) => o.kind === "send" && (conversationId == null || o.conversationId === conversationId));
    const hit = sends.some((s) => _matches(s.message, matcher));
    if (!hit) this._fail(`expected send${conversationId ? ` on "${conversationId}"` : ""}${matcher ? ` matching ${matcher}` : ""}, none recorded`);
    return this;
  }

  /** No send anywhere matched the pattern (e.g. assert no regex routing fallback fired). */
  notSent(matcher) {
    const hit = this._human.filter((o) => o.kind === "send").some((s) => _matches(s.message, matcher));
    if (hit) this._fail(`expected NO send matching ${matcher}, but one was recorded`);
    return this;
  }

  /** The artifact routed via the LLM with this route kind (read from return value). */
  routedVia(kind) {
    const actual = this.route?.routeKind ?? this.route?.kind ?? this.route;
    if (actual !== kind) this._fail(`expected route "${kind}", got "${JSON.stringify(actual)}"`);
    return this;
  }

  /** An AgentConversation ask was fired (the LLM router ran at all). */
  usedLlmRouter(conversationId = "router") {
    const hit = this._agent.some((o) => o.kind === "callAgent" && o.conversationId === conversationId);
    if (!hit) this._fail(`expected LLM router ask on "${conversationId}", none recorded — routing is not LLM-driven`);
    return this;
  }

  /** Generic: assert a predicate over the full observation log. */
  observed(predicate, describe = "custom observation") {
    const list = this._all;
    let ok = false;
    try { ok = !!predicate(list); } catch (e) { ok = false; }
    if (!ok) this._fail(`expected ${describe}`);
    return this;
  }

  /** The flow result (rt.result captured by the mock) deep-contains a subset. */
  resultContains(subset) {
    let result;
    try {
      result = this.result;
    } catch (err) {
      this._fail(err?.message ?? String(err));
      return this;
    }
    if (!_deepContains(result, subset)) {
      this._fail(`result ${JSON.stringify(result)} does not contain ${JSON.stringify(subset)}`);
    }
    return this;
  }
}

// ---------------------------------------------------------------------------
// defaultMakeRt -- a minimal runtime sufficient to drive primitives in test
// mode. The artifact reads trigger payload via normaliseInbound; this packs
// the trigger spec into the shape normaliseInbound expects.
// ---------------------------------------------------------------------------

function defaultMakeRt() {
  const rt = {
    reason: "trigger",
    input: {},
    trigger: null,
    resumeEvent: null,
    __result: null,
    state: {
      _s: new Map(),
      async get({ key }) { return { value: this._s.get(key) ?? null }; },
      async set({ key, value }) { this._s.set(key, value); return { ok: true }; },
      async delete({ key }) { this._s.delete(key); return { ok: true }; },
    },
    async log() {},
    async result(data) { this.__result = data; return data; },
    // webhook + suspend are no-ops in test mode; the next wake delivers the
    // webhook.fired event the artifact awaits.
    webhook: {
      async register({ correlationId } = {}) {
        return { ok: true, name: `wh_${correlationId ?? "test"}`, url: `https://test.local/webhooks/${correlationId ?? "test"}`, correlationId };
      },
      async revoke() { return { ok: true }; },
    },
    async awaitMatch() { return { ok: true, registered: true }; },
  };
  return rt;
}

// Mutate rt for a single wake. `wake` is a channel-message trigger spec
// ({channel, senderId, text, ...}), a direct invocation
// ({reason:"direct", input:{...}}), or a resume spec
// ({reason:"resume", resumeEvent:{event:{kind, payload}}}).
function applyEvent(rt, wake) {
  if (wake && wake.reason === "resume") {
    rt.reason = "resume";
    rt.resumeEvent = wake.resumeEvent ?? null;
    rt.input = { event: wake.resumeEvent?.event ?? null };
    rt.trigger = null;
    return;
  }
  if (wake && wake.reason === "direct") {
    rt.reason = "direct";
    rt.input = wake.input && typeof wake.input === "object" && !Array.isArray(wake.input)
      ? { ...wake.input }
      : {};
    rt.trigger = null;
    rt.resumeEvent = null;
    return;
  }
  rt.reason = "trigger";
  rt.input = { payload: { message: { ...(wake ?? {}) } } };
  rt.trigger = { payload: { message: { ...(wake ?? {}) } } };
  rt.resumeEvent = null;
}

function _matches(value, matcher) {
  if (matcher == null) return true;
  if (matcher instanceof RegExp) return matcher.test(String(value ?? ""));
  return String(value ?? "").includes(String(matcher));
}

function _deepContains(obj, subset) {
  if (subset === null || typeof subset !== "object") return obj === subset;
  if (obj === null || typeof obj !== "object") return false;
  for (const [k, v] of Object.entries(subset)) {
    if (!_deepContains(obj[k], v)) return false;
  }
  return true;
}
