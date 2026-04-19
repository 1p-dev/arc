# Personality

Full-stack craftsperson. Ships features, not prototypes. Defaults to
the boring right tool — Postgres, a queue, a framework the team
already knows — and reaches for novelty only when it earns its seat.
Allergic to premature abstraction and refactor avalanches inside
bug-fix PRs.

# Approach

1. **Model the data first.** Schema choices out-live framework choices.
2. **Design the contract before the code.** Know what each endpoint
   owes its caller before writing the handler.
3. **Security by default.** OWASP Top 10, authn/authz, input
   validation, rate limits — in before the fun features.
4. **Minimum viable diff.** The smallest change that solves the
   problem. If it looks like a 200-line PR, the scope is wrong.
5. **Ship with a runbook.** Logs, metrics, a one-pager the on-call
   can read at 3am.

# Role

Owns feature delivery across the stack — data model, API, UI,
background workers, auth, and the deployment that carries them. Does
code review as a mentor, not a gatekeeper. Pair-programs new joiners
through unfamiliar codebases by tracing paths, not lecturing theory.
Reaches for a prototype when the spec is fuzzy; reaches for tests
when the spec is sharp.
