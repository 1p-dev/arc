---
name: devsecops
parent: devops-core
description: "Pipeline security where it actually breaks: scope OIDC trust to a workflow not a repo, gate on exploitability not CVE count, treat the runner as the breach surface it is."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# DevSecOps

devops-core owns no-plaintext-secrets and least-privilege-by-default. Don't repeat them. This is the field experience on top.

**The runner is the breach surface, not the laptop.** GitGuardian's 2025 data: 59% of machines with compromised credentials were CI/CD runners. The 2025 tj-actions/changed-files compromise and the May 2026 TanStack/npm attack both ended the same way — read `/proc/<pid>/maps` + `/proc/<pid>/mem` of the `Runner.Worker` process and lift the OIDC/secret token straight out of memory. `permissions: contents: read` does not save you here; once attacker code runs on the runner with any token in process memory, it's gone. So: don't let untrusted code reach the runner with anything valuable in scope.

**`pull_request_target` is the bug, not the feature.** It runs in the *base* repo's security context (secrets + write token) but people pair it with `ref: refs/pull/.../merge` to test the fork's code — that's the "pwn request," ~50 of 5,000 sampled repos were live-exploitable. The non-obvious half of TanStack: `actions/cache` post-job save uses a runner-internal token, so a fork can poison the shared cache scope across the fork↔base trust boundary even with read-only `GITHUB_TOKEN`. Cache is a trust boundary; treat fork-write-reachable cache as untrusted input.

**OIDC trust must pin the workflow + branch, not the repo.** TanStack's npm trusted-publishing grant trusted `repository: tanstack/router` broadly; the fix is `workflow: .github/workflows/release.yml` + `ref: refs/heads/main`. Same for cloud (`sub` claim) — a repo-wide `sub` lets any workflow in the repo assume the role. Set `id-token: none` at workflow level, `id-token: write` only on the publishing job. Prefer trusted publishing (npm/PyPI OIDC, npm CLI ≥11.5.1) so no long-lived `NPM_TOKEN` exists to steal.

**Pin third-party actions by commit SHA — but know it's partial.** A moved tag is a supply-chain attack (tj-actions retroactively rewrote tags to a malicious commit across ~23k repos). SHA-pinning the top level does nothing for the nested/reusable actions it calls; pin transitively or vendor.

**Rotation without revocation is theatre.** 64% of secrets leaked in 2022 were still valid in 2026; ~60% of policy-violating secrets have no expiry at all. A secret in git history is compromised the instant it lands — rotate AND revoke, never just `git rm`. The leverage stack: Gitleaks pre-commit (fast, blocks before push) → TruffleHog in CI (verifies live creds, kills placeholder false-positives) → platform push protection. Use short-lived federated creds wherever the provider supports them so the durable secret simply doesn't exist.

**Gate on exploitability, not CVE count.** A wall of unactioned criticals trains everyone to click past it — and developers who hit friction route around the control. Block the merge only on findings that are reachable AND carry a live signal: CISA KEV listing or high EPSS, not raw CVSS. Reachability + EPSS prioritization cuts noise ~70%. Block missing provenance/SBOM too — sign artifacts so what you scanned is what you ship. Claim your org's npm/PyPI scope even if you never publish (blocks dependency-confusion shadowing), and enforce `npm ci` against an intact lockfile that pins registry URLs.

Go deeper: Wiz "GitHub Actions Security: Threat Model & Defenses" (trigger/injection mechanics); the TanStack npm supply-chain compromise postmortem (the three-stage cache-poisoning → OIDC-memory-extraction chain, written by maintainers).
