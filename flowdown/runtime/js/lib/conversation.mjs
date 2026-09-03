// HumanConversation + AgentConversation primitives.
//
// One party (human OR LLM), multi-turn, identified by a stable id so an
// artifact can hold many parallel conversations. Owns the smoke-key
// naming, target normalisation, history, and test-mode short-circuit
// so the artifact never reinvents that plumbing.
//
// Both classes expose a static __test hook the scenario runner reads.
// FLOWDOWN_TEST_MODE scenario tests use the in-memory hooks below. During a
// FLOWDOWN_ACCEPTANCE_SMOKE, human asks keep the real suspend/resume path and
// structured agent calls go through the runtime, where the build's case-local
// smoke tape supplies an exact schema-checked response.
//
// Runtime API commitment (PLAN §12): all calls go through the new
// camelCase API (rt.askHuman / rt.awaitMatch / rt.callAgentJson /
// rt.notifyHuman). Old underscore-form artifacts continue to work
// against the runtime directly; they migrate when they recompile.

/**
 * Can the runtime deliver to this target at all? (#593)
 *
 * Not a validation of whether the party exists -- that is the run's business
 * and cannot be known at build time. This is the narrower question the smoke
 * CAN answer: does the target have the shape one of the delivery routes
 * accepts. A session needs a `sessionKey` (injected, #592); a channel needs a
 * `channel` and an `address`, which is what `notify_human` means by a concrete
 * destination.
 *
 * The message names the target, because "not deliverable" alone tells whoever
 * reads a failed build only that something is wrong.
 */
function assertTargetDeliverable(target) {
  const described = (() => {
    try {
      return JSON.stringify(target);
    } catch {
      return String(target);
    }
  })();
  if (!target || typeof target !== "object") {
    throw new Error(`HumanConversation cannot deliver to this target: ${described}`);
  }
  if (target.kind === "session") {
    if (typeof target.sessionKey === "string" && target.sessionKey) return;
    throw new Error(`HumanConversation cannot deliver to a session target with no sessionKey: ${described}`);
  }
  if (target.kind === "channel") {
    const hasAddress = typeof target.address === "string" && target.address;
    const hasChannel = typeof target.channel === "string" && target.channel;
    if (hasAddress && hasChannel) return;
    throw new Error(
      `HumanConversation cannot deliver to this channel target: notify_human needs both a channel and an address -- ${described}`,
    );
  }
  throw new Error(`HumanConversation cannot deliver to an unknown target kind: ${described}`);
}

function isTestMode() {
  return process.env.FLOWDOWN_TEST_MODE === "1"
    || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
    || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
}

// ---------------------------------------------------------------------------
// ConversationBase -- shared state container. Not exported directly; subclass.
// ---------------------------------------------------------------------------

class ConversationBase {
  constructor(rt, opts = {}) {
    if (!rt) throw new Error("Conversation requires a runtime (rt)");
    this.rt = rt;
    this.id = String(opts.id ?? "default");
    this.history = [];
  }

  _record(kind, data) {
    const entry = { kind, at: new Date().toISOString(), ...data };
    this.history.push(entry);
    if (isTestMode()) {
      _testStore.observations.push({
        conversationKind: this._kind,
        conversationId: this.id,
        ...entry,
      });
    }
  }
}

// Single shared in-memory test store -- the scenario runner resets it
// between scenarios. Lives at module scope so both HumanConversation and
// AgentConversation observations land in one ordered log.
const _testStore = {
  observations: [],
  scriptedHumanReplies: new Map(),  // key: `${conversationId}::${stepName}`
  scriptedAgentReplies: new Map(),
};

// ---------------------------------------------------------------------------
// HumanConversation -- one human party (operator, named contact, channel
// address). Multi-turn via ask/send. Each ask exits the artifact in
// production; the reply arrives on a resume invocation, extracted via
// replyTo(stepName).
// ---------------------------------------------------------------------------

export class HumanConversation extends ConversationBase {
  constructor(rt, opts = {}) {
    super(rt, opts);
    if (!opts.target) throw new Error("HumanConversation requires opts.target");
    this.target = opts.target;
    this.skills = opts.skills;
    // Conversation-level default subject. On email this becomes the message
    // subject line; other channels ignore it. A per-call opts.subject on
    // ask()/send() overrides this. Set it so outbound email always carries a
    // meaningful subject (an empty subject is bad practice and some servers
    // file it as spam). For replies, prefer a per-call `Re: <original>`.
    this.subject = opts.subject;
  }

  get _kind() { return "human"; }

  /**
   * Fire an ask to the conversation's party. In production: registers
   * the ask, awaits the match (which suspends the artifact -- exit 0
   * after this point until resume). In test mode: returns the scripted
   * reply registered via HumanConversation.__test.feed(...).
   *
   * The stepName is the smokeKey (auto-prefixed) AND the test-feed key.
   * Choose stable, distinct names per ask within a conversation.
   *
   * opts.subject sets the email subject line for this ask (falls back to
   * the conversation's subject). Non-email channels ignore it. Always pass
   * one when the party may be on email so the question doesn't arrive with
   * an empty subject.
   */
  async ask(stepName, prompt, schema, opts = {}) {
    if (typeof stepName !== "string" || !stepName) {
      throw new Error("HumanConversation.ask requires a non-empty stepName");
    }
    const subject = opts.subject ?? this.subject;
    this._record("ask", { step: stepName, target: this.target, prompt, schema, subject });

    // Scenario unit tests (scenarios.test.mjs) script replies inline via
    // __test.feed — fast, no runtime. The BUILD acceptance smoke
    // (FLOWDOWN_ACCEPTANCE_SMOKE=1) deliberately does NOT take this shortcut: it
    // falls through to the real ask path below so the build exercises the actual
    // suspend→resume (the send is suppressed by the runtime in smoke). That is the
    // live-resume build check — the inline path here is what used to hide broken
    // resume code from the build.
    if (isTestMode() && process.env.FLOWDOWN_ACCEPTANCE_SMOKE !== "1") {
      const key = `${this.id}::${stepName}`;
      if (!_testStore.scriptedHumanReplies.has(key)) {
        throw new Error(
          `HumanConversation: no scripted reply for "${key}". `
          + `Use HumanConversation.__test.feed(conversationId, stepName, reply) first.`,
        );
      }
      const reply = _testStore.scriptedHumanReplies.get(key);
      this._record("reply", { step: stepName, payload: reply, source: "test" });
      return reply;
    }

    const target = this._resolveTarget();
    const { correlationId } = await this.rt.askHuman({
      target,
      goal: prompt,
      schema,
      ownerStep: stepName,
      skills: this.skills,
      hardTimeoutMs: opts.hardTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      metadata: {
        __rt: { smokeKey: `ask_human:step=${stepName}` },
        conversationId: this.id,
        step: stepName,
        // The runtime's ask_human delivery reads metadata.subject and uses
        // it as the email subject line. Without it, email asks arrive with
        // no subject.
        ...(subject ? { subject } : {}),
      },
    });
    // Persist enough to find the reply on resume.
    await this.rt.state.set({
      key: `__conv.${this.id}.${stepName}`,
      value: { correlationId, kind: "human", at: new Date().toISOString() },
    });
    await this.rt.awaitMatch({
      match: { kind: "correlation", id: correlationId },
    });
    // Production: control exits via process.exit(0) after awaitMatch returns.
    // The next resume invocation runs main again from the top; the artifact
    // dispatches on rt.reason === "resume" and calls replyTo(stepName) to
    // pull the inbound out of the resume event.
    return null;
  }

  /**
   * On a resume invocation, extract the reply payload for a given
   * step. Returns null on initial trigger; throws on ask.timeout /
   * ask.failed.
   */
  replyTo(stepName) {
    if (this.rt.reason !== "resume") return null;
    const event = this.rt.resumeEvent?.event ?? this.rt.input?.event;
    if (!event) return null;
    if (event.kind === "ask.completed") {
      const payload = event.payload ?? event.value ?? null;
      this._record("reply", { step: stepName, payload, source: "resume" });
      return payload;
    }
    if (event.kind === "ask.timeout") {
      throw new Error(`HumanConversation ask "${stepName}" timed out`);
    }
    if (event.kind === "ask.failed") {
      throw new Error(`HumanConversation ask "${stepName}" failed: ${event.reason ?? "unknown"}`);
    }
    return null;
  }

  /**
   * Fire-and-forget message to the conversation's party. Returns
   * immediately. Dry-run in test mode (recorded, not delivered).
   *
   * opts.subject sets the email subject line (falls back to the
   * conversation's subject). Non-email channels ignore it. Pass one
   * whenever the party may be on email — an empty subject is bad practice.
   */
  async send(message, opts = {}) {
    const subject = opts.subject ?? this.subject;
    this._record("send", { target: this.target, message, subject });
    // The BUILD acceptance smoke resolves the target and asserts the runtime
    // could deliver to it, without calling the verb (#593). It used to return
    // here before resolving anything, so the smoke was silent about `send()`
    // altogether: an artifact whose only human-facing act is a send could be
    // accepted with nothing having attempted delivery, which is how #592 --
    // a session target `notify_human` refuses -- reached a customer-facing run.
    //
    // Same carve-out `ask()` already uses, so this file gains no new concept.
    // Plain FLOWDOWN_TEST_MODE and FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS are
    // DELIBERATELY untouched: scenario unit tests run under those with
    // placeholder targets, and asserting deliverability there would fail suites
    // that are not making a claim about delivery.
    if (process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1") {
      // The DECLARED target, not `_resolveTarget()`. Under the smoke that
      // helper substitutes a synthetic `{kind:"session", sessionKey:"smoke:…"}`
      // so `ask()`'s tape entries match -- and that substitute is always
      // deliverable, so asserting on it would be a check that cannot fail. The
      // thing the build must judge is what the artifact actually declared.
      assertTargetDeliverable(this.target);
      return { ok: true, dryRun: true };
    }
    if (isTestMode()) return { ok: true, dryRun: true };
    const target = this._resolveTarget();
    // A session target is delivered by injection, not by notify_human (#592).
    // `notify_human` is one-shot and needs a concrete (channel, address)
    // destination; it refuses `kind:"session"` by design. So a conversation
    // pointed at a session -- the shape a flow uses to reply to the chat that
    // triggered it -- could be constructed, could pass the build's acceptance
    // smoke, and then could not deliver. This is the route the working
    // artifacts used directly, taken here so the construct stops being a trap.
    //
    // `subject` and `urgency` are dropped on this path and nothing is lost by
    // it: a session turn has no subject line, and the doc above already says
    // non-email channels ignore it. Nothing regresses either way, because this
    // call throws today.
    //
    // No idempotency key is passed: the runtime generates a unique one per
    // call, and a stable one derived from the conversation id would make a
    // SECOND send in the same conversation a silent no-op.
    if (target && target.kind === "session") {
      return this.rt.injectIntoSession({ sessionKey: target.sessionKey, message });
    }
    return this.rt.notifyHuman({
      target,
      message,
      subject,
      urgency: opts.urgency,
      skills: this.skills,
    });
  }

  _resolveTarget() {
    if (process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1") {
      // Acceptance smoke pins to a synthetic session so tape entries match.
      return { kind: "session", sessionKey: `smoke:${this.id}` };
    }
    return this.target;
  }

  // -------------------------------------------------------------------------
  // Test hook -- the scenario runner reads observations and feeds replies.
  // -------------------------------------------------------------------------
  static __test = {
    /** Register a reply for a future ask(stepName) call on a conversation. */
    feed(conversationId, stepName, reply) {
      _testStore.scriptedHumanReplies.set(`${conversationId}::${stepName}`, reply);
    },
    /** Read every observation across all conversations. Filter by kind if you want. */
    observe(filter = {}) {
      return _testStore.observations.filter((o) => {
        if (filter.conversationKind && o.conversationKind !== filter.conversationKind) return false;
        if (filter.conversationId && o.conversationId !== filter.conversationId) return false;
        if (filter.kind && o.kind !== filter.kind) return false;
        if (filter.step && o.step !== filter.step) return false;
        return true;
      });
    },
    /** Pending asks: registered via ask() but not yet fed a reply. */
    pendingAsks() {
      const asks = _testStore.observations.filter((o) => o.conversationKind === "human" && o.kind === "ask");
      return asks.filter((ask) => {
        const key = `${ask.conversationId}::${ask.step}`;
        return !_testStore.scriptedHumanReplies.has(key);
      });
    },
    /** Clear all test state. The scenario runner calls this before each scenario. */
    reset() {
      _testStore.observations.length = 0;
      _testStore.scriptedHumanReplies.clear();
      _testStore.scriptedAgentReplies.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// AgentConversation -- one LLM party. Multi-turn (each ask is a separate
// call_agent) but each call resolves in-process; no exit/resume needed.
// Schema-validated; returns the parsed response value.
// ---------------------------------------------------------------------------

export class AgentConversation extends ConversationBase {
  constructor(rt, opts = {}) {
    super(rt, opts);
    this.agentId = opts.agentId;
    this.skills = opts.skills;
    this.defaultTimeoutMs = opts.timeoutMs ?? 180_000;
  }

  get _kind() { return "agent"; }

  /**
   * Ask the LLM a question with a JSON schema; returns the parsed answer.
   * The history of prior asks in this conversation IS NOT auto-prepended
   * to the prompt -- the artifact must do that explicitly if it wants
   * multi-turn memory. (Why: most use cases are stateless classifiers.)
   */
  async ask(stepName, prompt, schema, opts = {}) {
    if (typeof stepName !== "string" || !stepName) {
      throw new Error("AgentConversation.ask requires a non-empty stepName");
    }
    if (!schema) {
      throw new Error("AgentConversation.ask requires a JSON schema");
    }
    this._record("callAgent", {
      step: stepName,
      prompt,
      schema,
      agentId: this.agentId,
    });

    // Scenario unit tests script replies through the in-memory hook. Acceptance
    // keeps the real runtime RPC but the gateway resolves an exact case-local
    // smoke fixture, schema-validates it, and refuses a modern call without one.
    if (isTestMode() && process.env.FLOWDOWN_ACCEPTANCE_SMOKE !== "1") {
      const key = `${this.id}::${stepName}`;
      if (!_testStore.scriptedAgentReplies.has(key)) {
        throw new Error(
          `AgentConversation: no scripted reply for "${key}". `
          + `Use AgentConversation.__test.feed(conversationId, stepName, reply) first.`,
        );
      }
      const reply = _testStore.scriptedAgentReplies.get(key);
      this._record("agentReply", { step: stepName, payload: reply, source: "test" });
      return reply;
    }

    const response = await this.rt.callAgentJson({
      agentId: this.agentId,
      prompt,
      schema,
      skills: this.skills,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      metadata: {
        __rt: { smokeKey: `call_agent:conversation=${this.id}:step=${stepName}` },
        step: stepName,
        conversationId: this.id,
      },
    });
    // The runtime returns the schema-validated JSON under `data`
    // ({status, text, data, ...}). Older shapes used `value`. Read `data`
    // first so the artifact gets the parsed object, not the envelope —
    // otherwise every field (e.g. route.kind) reads undefined.
    const value = response?.data ?? response?.value ?? response;
    this._record("agentReply", { step: stepName, payload: value, source: "runtime" });
    return value;
  }

  /**
   * Free-form text response (no schema). Use sparingly -- prefer
   * structured ask() so the artifact's code is typed.
   */
  async askText(stepName, prompt, opts = {}) {
    this._record("callAgentText", {
      step: stepName,
      prompt,
      agentId: this.agentId,
    });
    if (isTestMode()) {
      const key = `${this.id}::${stepName}`;
      const reply = _testStore.scriptedAgentReplies.get(key) ?? "";
      this._record("agentReply", { step: stepName, payload: reply, source: "test" });
      return reply;
    }
    const response = await this.rt.callAgentText(prompt, {
      agentId: this.agentId,
      skills: this.skills,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      metadata: { step: stepName, conversationId: this.id },
    });
    const text = response?.text ?? String(response ?? "");
    this._record("agentReply", { step: stepName, payload: text, source: "runtime" });
    return text;
  }

  // -------------------------------------------------------------------------
  // Test hook -- same observations buffer as HumanConversation; separate
  // scripted-replies map (the runner can feed both).
  // -------------------------------------------------------------------------
  static __test = {
    feed(conversationId, stepName, reply) {
      _testStore.scriptedAgentReplies.set(`${conversationId}::${stepName}`, reply);
    },
    observe(filter = {}) {
      return _testStore.observations.filter((o) => {
        if (filter.conversationKind && o.conversationKind !== filter.conversationKind) return false;
        if (filter.conversationId && o.conversationId !== filter.conversationId) return false;
        if (filter.kind && o.kind !== filter.kind) return false;
        if (filter.step && o.step !== filter.step) return false;
        return true;
      });
    },
    pendingAsks() {
      const calls = _testStore.observations.filter((o) => o.conversationKind === "agent" && o.kind === "callAgent");
      return calls.filter((call) => {
        const key = `${call.conversationId}::${call.step}`;
        return !_testStore.scriptedAgentReplies.has(key);
      });
    },
    reset() {
      _testStore.observations.length = 0;
      _testStore.scriptedHumanReplies.clear();
      _testStore.scriptedAgentReplies.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Convenience: reset both subclasses' state in one call. Scenario runner
// uses this so the test sees a clean state per scenario regardless of
// which conversation kinds the artifact uses.
// ---------------------------------------------------------------------------

export function resetConversationTestState() {
  _testStore.observations.length = 0;
  _testStore.scriptedHumanReplies.clear();
  _testStore.scriptedAgentReplies.clear();
}
