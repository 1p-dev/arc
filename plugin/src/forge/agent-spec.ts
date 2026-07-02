/**
 * The single agent-creation spec.
 *
 * Every creation journey -- pick a catalogue/marketplace pack, craft by hand,
 * synthesise a fresh pack, or hybrid -- produces ONE `AgentSpec`, and one
 * pipeline (`createAgentFromSpec`) consumes it. This is the spine of the
 * unified-creation build (planning/agent-forge-v2/unified-creation-build.md).
 *
 * Promoted from the old inline `ForgeDraft` (which is kept as a deprecated
 * alias so existing imports keep compiling).
 */

/**
 * Where a pack's bytes come from. The orchestrator resolves this to a local
 * `skills/` dir via `PackSource.materialise()`; creation never needs to know
 * which kind fired.
 *
 * `source` is additive: when absent, callers fall back to `sourceTemplateId`
 * (back-compat = `{ kind: "bundled", id }`). Until `PackSource` lands (build
 * step 3) the orchestrator still resolves the pack dir from `sourceTemplateId`,
 * so this union is declared but not yet load-bearing -- zero behavior change.
 */
export type PackSourceHandle =
  | { kind: "bundled"; id: string }                 // a catalogue pack id
  | { kind: "synthesised"; dir: string }            // a freshly synthesised pack dir
  | { kind: "remote"; url: string; hash?: string }  // future marketplace (deferred)
  | { kind: "manual" };                             // hand-crafted, no pack dir

export interface AgentSpec {
  id?: string;
  name?: string;
  title?: string;
  domain?: string;
  description?: string;
  roleBody?: string;
  emoji?: string;
  avatarDataUrl?: string;
  sandbox?: boolean;
  owner?: string;
  channel?: string;
  skills?: { forceLoaded?: string[]; hinted?: string[] };
  knowledge?: Array<{ path: string; content: string }>;
  tools?: unknown[];
  /**
   * Index-time search aliases for the new agent's capability profile.
   * Usually resolved from the source pack's template.yaml `searchKeywords`
   * by the orchestrator (explicit values here win). Lands on the agent's
   * AgentProfile so the context_search `agents` provider can route to the
   * forged agent by the same operator language as its template.
   */
  searchKeywords?: string[];
  /**
   * Where the pack came from. Optional + additive. When absent, the
   * orchestrator falls back to `sourceTemplateId`
   * (= `{ kind: "bundled", id: sourceTemplateId }`).
   */
  source?: PackSourceHandle;
  /**
   * Owner facts to seed into the new agent's USER.md at creation, so an internal
   * worker knows who the platform owner is from birth -- and the first-meeting
   * pre-fill walks in already configured (it reads USER.md). Contributed by the
   * create-flow driver: main passes what it already knows (from its own USER.md +
   * memory) as DATA in the spec. Seeded server-side at create time -- NOT via the
   * agent's runtime file tools, which can't touch the protected USER.md.
   *
   * NEVER seeded into sandboxed customer-facing agents -- they serve external
   * customers, not the owner, so the owner's profile must not leak to them. All
   * fields optional; an all-empty object is a no-op.
   */
  ownerProfile?: {
    name?: string;
    callThem?: string;
    pronouns?: string;
    timezone?: string;
    commPrefs?: string;
    notes?: string;
  };
  /**
   * Chat-home starter prompts (the rotating suggestions under the composer),
   * 5-10 short first-person prompts a user would actually type to THIS agent.
   * Written to `<workspace>/example-prompts.md` at creation (one per blank-line
   * paragraph) so the new agent shows its own starters instead of falling back
   * to main's platform default. Optional + additive: an explicit array here wins
   * over a pack-shipped `example-prompts.md`; when both are absent the runtime
   * falls back to the platform default. Synthesised packs ship these in the pack
   * file (see `synthesise-peks`); the craft/conversational paths pass them here.
   */
  examplePrompts?: string[];
  /**
   * @deprecated Back-compat sugar for `source: { kind: "bundled", id }`.
   * Still read everywhere today (e.g. `agent.forge.commit` resolves the pack
   * dir and the tag category from it). The orchestrator will normalise it into
   * `source` once `PackSource` lands. Catalogue packs set this; synthesised /
   * manual specs leave it empty.
   */
  sourceTemplateId?: string;
}

/**
 * @deprecated Alias kept so existing imports keep compiling. Use `AgentSpec`.
 */
export type ForgeDraft = AgentSpec;
