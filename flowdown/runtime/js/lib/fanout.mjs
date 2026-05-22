// Fanout -- send to N parties on (possibly different) channels, collect
// replies that arrive in any order, and decide when the flow can advance
// using a DECLARATIVE rule (not a compiler-written lambda -- PLAN §10.2).
//
// This is the group-meeting-scheduler shape generalised: invite N people,
// each replies whenever, advance when a quorum / unanimity / deadline rule
// is satisfied. Built on HumanConversation (one per party) so each party's
// send/ask/reply goes through the same plumbing + test hook.
//
// Declarative rules (evaluated by evaluateRule, never eval'd):
//   { kind: "all" }                       -> every party responded
//   { kind: "quorum", n: 3 }              -> at least n parties responded
//   { kind: "quorum", fraction: 0.5 }     -> at least half responded
//   { kind: "required", ids: [...] }      -> these specific parties responded
//   { kind: "any" }                       -> at least one responded
//   { kind: "deadline" }                  -> handled by the runtime timer,
//                                            not here; Fanout exposes
//                                            isSatisfied() for the rest
//
// Rules compose: { kind: "or", rules: [...] } / { kind: "and", rules: [...] }.

import { HumanConversation } from "./conversation.mjs";

export class Fanout {
  /**
   * @param rt runtime
   * @param opts.parties  Array<{ id, target, channel? }>
   * @param opts.rule     declarative rule object (see module header)
   * @param opts.skills   skills passed to each party's conversation
   * @param opts.id       fanout id (namespaces the conversations)
   */
  constructor(rt, opts = {}) {
    if (!rt) throw new Error("Fanout requires a runtime (rt)");
    if (!Array.isArray(opts.parties) || opts.parties.length === 0) {
      throw new Error("Fanout requires a non-empty parties array");
    }
    this.rt = rt;
    this.id = String(opts.id ?? "fanout");
    this.rule = opts.rule ?? { kind: "all" };
    this.parties = opts.parties.map((p) => {
      if (!p?.id) throw new Error("each Fanout party needs an id");
      if (!p?.target) throw new Error(`Fanout party "${p.id}" needs a target`);
      return { id: String(p.id), target: p.target, channel: p.channel ?? null };
    });
    this._conversations = new Map(
      this.parties.map((p) => [
        p.id,
        new HumanConversation(rt, { id: `${this.id}:${p.id}`, target: p.target, skills: opts.skills }),
      ]),
    );
    // responses keyed by party id -> reply payload (or undefined if pending)
    this.responses = {};
  }

  /** The conversation for one party (for ad-hoc sends/asks). */
  party(id) {
    const conv = this._conversations.get(String(id));
    if (!conv) throw new Error(`Fanout has no party "${id}"`);
    return conv;
  }

  /**
   * Send the same message to every party (fire-and-forget). Returns the
   * per-party delivery results. Idempotency is the caller's job (use a
   * useState ledger if re-fanout must not double-send).
   */
  async sendAll(message, opts = {}) {
    const results = [];
    for (const p of this.parties) {
      const conv = this._conversations.get(p.id);
      results.push({ id: p.id, result: await conv.send(message, opts) });
    }
    return results;
  }

  /**
   * Record a party's reply (from a matched inbound). The artifact resolves
   * which party an inbound belongs to via matchToConversation, then calls
   * this with the party id + payload.
   */
  record(partyId, payload) {
    const id = String(partyId);
    if (!this._conversations.has(id)) {
      throw new Error(`Fanout.record: unknown party "${id}"`);
    }
    this.responses[id] = payload;
    return this;
  }

  /** Party ids that have replied. */
  responded() {
    return Object.keys(this.responses).filter((id) => this.responses[id] !== undefined);
  }

  /** Party ids still pending. */
  pending() {
    return this.parties.map((p) => p.id).filter((id) => this.responses[id] === undefined);
  }

  /** Has the advance rule been satisfied by the responses so far? */
  isSatisfied() {
    return evaluateRule(this.rule, {
      total: this.parties.length,
      responded: this.responded(),
      partyIds: this.parties.map((p) => p.id),
    });
  }

  /** Restore responses from persisted state (e.g. on resume). */
  hydrate(responses) {
    if (responses && typeof responses === "object") this.responses = { ...responses };
    return this;
  }
}

// ---------------------------------------------------------------------------
// evaluateRule -- pure, declarative, no eval. Exported for the scenario
// runner and unit tests.
// ---------------------------------------------------------------------------

export function evaluateRule(rule, ctx) {
  if (!rule || typeof rule !== "object") return false;
  const respondedSet = new Set(ctx.responded);
  switch (rule.kind) {
    case "all":
      return ctx.responded.length >= ctx.total && ctx.total > 0;
    case "any":
      return ctx.responded.length >= 1;
    case "quorum": {
      if (typeof rule.n === "number") return ctx.responded.length >= rule.n;
      if (typeof rule.fraction === "number") {
        return ctx.responded.length >= Math.ceil(ctx.total * rule.fraction);
      }
      throw new Error('quorum rule needs "n" or "fraction"');
    }
    case "required": {
      const ids = Array.isArray(rule.ids) ? rule.ids : [];
      return ids.every((id) => respondedSet.has(String(id)));
    }
    case "and": {
      const rules = Array.isArray(rule.rules) ? rule.rules : [];
      return rules.length > 0 && rules.every((r) => evaluateRule(r, ctx));
    }
    case "or": {
      const rules = Array.isArray(rule.rules) ? rule.rules : [];
      return rules.some((r) => evaluateRule(r, ctx));
    }
    default:
      throw new Error(`unknown fanout rule kind: ${rule.kind}`);
  }
}
