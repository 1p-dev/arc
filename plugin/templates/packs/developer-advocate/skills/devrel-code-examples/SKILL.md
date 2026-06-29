---
name: devrel-code-examples
parent: devrel-core
description: "Sample apps & SDK snippets as production code: generated from the spec, embedded into docs so they can't drift, CI-tested against the live SDK."
metadata: {"openclaw": {"emoji": "💻", "always": false}}
disable-model-invocation: true
---

# Sample apps & SDK snippets as production code

The hard problem isn't writing a clean sample — it's that the sample, the SDK it shows, and the docs it lives in drift apart silently, and a developer is the one who discovers it. Solve drift mechanically; discipline does not scale.

## The snippet in the docs must BE the tested file, not a copy of it

The single biggest failure mode is copy-paste between repo and docs page. Don't. Use transclusion: the doc references a real file/region and a build step inlines it, so a mismatch is a CI failure, not something a reader finds. Tools: `embedme` (`<!-- embedme path/to/file.ts#L4-L9 -->`), `embedmd`, or language-native executable docs — Python `doctest`, Rust `///` doctests (compiled and run by `cargo test`). If a snippet can't be a real tested artifact, it shouldn't be in the docs.

## Don't hand-write the same sample across N languages

The cross-language maintenance trap: keeping Python/JS/Go/Java/Ruby variants correct by hand requires one person "watching API changes like a hawk" — Stripe's actual history before they automated it. Generate per-language samples and SDK call snippets from the API spec (OpenAPI / internal DSL) so a spec change re-emits all of them. Hand-maintained polyglot examples is the smell that you'll ship a stale one.

## CI must execute against the LIVE SDK, on a schedule — not only on commit

On-commit tests catch your breakage; they miss the upstream's. Samples rot because the SDK, the API, or a transitive dep moved while your repo sat still. Add a nightly/weekly `schedule:` (cron) job that runs the samples against the current published SDK and the live (test-tier) API. This is what catches drift before a developer files the "your quickstart is broken" issue. Treat the green nightly as the real signal — a passing commit build proves nothing about staying current.

## Live-SDK CI has its own gotchas

- Use a **dedicated test account / test-mode keys** injected from CI secrets (sealed, never echoed), never prod creds and never committed — a leaked key in an example repo is the classic incident.
- Expect flakes from timing, expired tokens, and rate limits; track flake rate as a metric and fix within the sprint instead of blanket-retrying. Back off / serialize calls so the sample suite doesn't trip the rate limiter itself.
- Pin/lock deps for reproducibility, but pair it with a renovate/dependabot lane so "pinned" doesn't quietly mean "abandoned and CVE-ridden."

## Measure clone-to-running, not lines of sample

The metric that matters is **time-to-first-Hello-World** and the drop-off between `clone` and `it ran`. Instrument it, or walk it yourself on a clean machine; every undocumented prereq, manual step, or "left as an exercise" gap is a measurable stall point. A sample that needs a paragraph of caveats to run is a product bug — surface it as one.

## Won't do

Paste a snippet into a doc instead of transcluding the real file · hand-maintain the same example in five languages · gate samples only on commit-time CI · run examples against prod credentials · ship a sample that needs undocumented setup to reach first output.

Go deeper: brandur.org/fragments/stripe-codegen (spec→codegen→all languages, and why discipline didn't scale) · the `embedme`/`embedmd` READMEs (transclusion mechanics for keeping docs and code in sync).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
