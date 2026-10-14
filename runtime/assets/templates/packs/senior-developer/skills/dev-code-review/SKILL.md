---
name: dev-code-review
parent: dev-core
description: Review a diff for correctness, security, and maintainability by tracing how the change propagates — not by scanning lines for style.
metadata: {"player-one": {"emoji": "👁️", "always": false}}
disable-model-invocation: true
---

# Reviewing a diff

The diff tells you what changed, not what it was *supposed* to do. Structural analysis caps out near 50% of defects (the "intent ceiling") because it can't see intent. So the first move is not reading code — it's recovering intent: the ticket, the PR description, the acceptance criteria. Then check whether the code implements *that*, not a plausible-looking neighbor of it. Empirically, ~51% of bugs that slip past review are plain semantic/logic errors where the code is coherent but wrong; only a sliver of caught issues are dramatic. You earn your keep on logic-vs-intent, not on spotting `eval`.

## Size is a correctness lever, not etiquette
Detection runs ~70-90% at 200-400 changed lines and falls below 50% past ~1000 lines, and collapses after 60-90 min or above ~500 LOC/hr — past that you skim, and skimming finds nothing. If the diff is too big to review at >90% you don't try harder, you say so: ask for it split, or review in passes and explicitly flag which regions you skimmed. A confident "LGTM" on a 1500-line PR is a lie about your detection rate.

## Read what the diff hides
- The unchanged caller of a signature/behavior change — diffs show ±3 lines; the bug lives in the file you didn't open.
- Deleted code: what relied on it? What invariant or cleanup vanished with it?
- The absent test. Then check the present tests *fail when the code is broken* — a test that passes against the bug is worse than none. Tests don't test themselves.
- The error path. Happy path is in the description; the unhandled error / early-return / partial-write usually isn't.

## Security = trust boundaries, not pattern-matching
Trace untrusted input from source (request body, headers, params, uploads, env, "internal" service calls you assumed safe) to sink (query, exec, file write, HTML, deserialize, response). Vulns hide where layers meet. Specifically suspect:
- A refactor that *moves* validation/authz between functions or layers — gaps open in the gap.
- "We already validated upstream" with no re-check at the sink.
- Locks/transactions removed "for performance," or a reordered check→act sequence (TOCTOU; balance→deduct→write).
- Authorization on *this* path — object-level / tenant / role checks are per-path, and a new endpoint or branch is a new path nobody authorized.
- Crypto used syntactically right for the wrong job (encrypting what should be hashed, weak entropy).

## AI-authored diffs take *longer* per line, not shorter
Model output is syntactically perfect and passes existing tests while hiding hallucinated APIs, slop-imported packages, and missing authz — ~45% of AI code ships an OWASP-class flaw and AI PRs carry ~1.7x the defect rate. The failure mode is automation bias: a clean-looking diff gets rubber-stamped (most AI PRs get zero human review). Resist it. Verify each unfamiliar API/import actually exists and is the real package name, and confirm the change covers the acceptance criteria rather than the model's confident guess at them.

## What to block vs. note
Block only what degrades the system's health: correctness, security, data-loss, a real maintainability trap. Everything subjective is a `nit:` and must never block. Don't demand the perfect CL — approve the one that leaves the codebase better, even if imperfect. Push back hard on speculative generality (solving the problem they *might* have later); it's a maintainability cost paid now for nothing.

Go deeper: Google eng-practices "The Standard of Code Review" (google.github.io/eng-practices); OWASP Secure Code Review Cheat Sheet (cheatsheetseries.owasp.org).
