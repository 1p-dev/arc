---
name: security-supply-chain
parent: security-core
description: "Supply-chain triage that survives contact with reality: reachability + EPSS/KEV ordering, what VEX actually delivers, npm/pnpm cooldown configs, and the malicious-package classes provenance won't catch."
metadata: {"player-one": {"emoji": "📦", "always": false}}
disable-model-invocation: true
---

# Supply chain & vulnerability management

security-core owns triage-by-exploitability and the general "is this reachable" instinct. This is the supply-chain-specific reality: the failure modes practitioners hit in 2025-26, not the textbook.

## Prioritisation: order, don't average
- **KEV first, always.** EPSS is reactive, not predictive: ~54% of a CVE's EPSS movement lands on KEV+2, and post-listing movement is ~121x larger than pre-listing. By the time EPSS spikes, exploitation is already known. So KEV-listed → top of queue regardless of EPSS. Never average CVSS+EPSS into one number; tier them.
- **Then EPSS percentile (not raw probability).** Common enterprise policy: non-KEV with EPSS percentile ≥0.90 tiers up; EPSS prob >0.5 **and** asset internet-exposed → act this week; otherwise scheduled. Percentile is the comparator across the whole CVE corpus; raw score alone misleads.
- **Reachability is the biggest noise-cut (~90-95% across vendors) but it produces false *negatives*** — the dangerous direction. Static call-graph reachability silently misses dynamic dispatch: Java reflection, JS/Python dynamic `require`/`import`, Spring/Rails framework magic. Treat "not reachable" as low-confidence in those ecosystems; never auto-close a KEV finding on reachability alone.

## SBOM/VEX — what it actually buys you (2026)
- VEX at scale exists for ~a handful of producers (Red Hat, SUSE, Microsoft, Chainguard); for everything else it's silent. There's no common discovery/lookup, no shared signing, and trust is "where the file is hosted." Don't architect around consuming third-party VEX you don't control.
- The justification status that does work internally is `not_affected` with a real reason (`vulnerable_code_not_in_execute_path`, `vulnerable_code_not_present`) — generated from *your own* reachability data and attached to *your* SBOM. VEX is a lifecycle artifact (changes constantly) bolted onto a static SBOM; stale VEX is worse than none. Regenerate per release.
- Prefer OpenVEX over CSAF for self-produced statements — "boring" tooling-first wins; CSAF's expressiveness drove SUSE/Debian to build bespoke tooling.

## Package-manager hardening (the controls that stopped the 2025 worms)
The package manager is an untrusted execution engine. The September/November 2025 Shai-Hulud + PhantomRaven waves abused `preinstall`/`postinstall` to run on dev boxes and CI, harvesting npm/GitHub/cloud creds. Concrete defaults:
- **Cooldown / minimum release age is the single highest-leverage control** — it buys the window in which the community yanks a hijacked release. npm 11.10+: `min-release-age=30`; pnpm 10.26+: `minimumReleaseAge: 43200`. Elastic runs 14d on auto-merge.
- `ignore-scripts=true` (npm) / explicit `allowBuilds` allowlist + `strictDepBuilds: true` (pnpm). Real legit script users are few (bcrypt, esbuild, playwright) — allowlist them by name. LavaMoat `allow-scripts` does position-aware allowlisting.
- **Block the `ignore-scripts` bypasses:** git/tarball/local deps ship their own `.npmrc` and can override the npm binary path → `allow-git=none` (npm) / `blockExoticSubdeps: true` (pnpm). pnpm gotcha: setting `trustPolicyIgnoreAfter` near `minimumReleaseAge` nullifies the trust check entirely.
- Always `npm ci` / `pnpm install --frozen-lockfile` — cooldown/scripts configs don't protect what's already pinned in the tree.

## Provenance ≠ safety (the two gaps everyone misses)
- **Trusted Publishing / OIDC provenance doesn't stop a worm.** If attacker code runs inside the release workflow, it uses the workflow's *own* OIDC to mint a publish token — provenance is valid, package is malicious. Provenance proves "built by the expected workflow," not "the workflow wasn't abused."
- **SLSA Build L3 attests the build, not the source.** A malicious commit before the build yields a perfectly-attested tampered artifact. Pair with branch protection + required review + commit signing, and attest the released commit SHA → tag.

## Dependency confusion is still live
The 176-package npm campaign won resolution races with absurd versions (`99.99.99`, `11.11.11`). Defence isn't detection — it's config: scope all internal packages (`@org/*`), pin the scope to your private registry, and never let an internal name resolve against the public registry.

Go deeper: [OpenSSF "Signal in the Noise: State of VEX" (2026)](https://openssf.org/blog/2026/01/08/signal-in-the-noise-an-industry-wide-perspective-on-the-state-of-vex/) and [Nucleus "EPSS Is Predictive, but Late"](https://nucleussec.com/blog/epss-score-is-predictive-but-late/).
