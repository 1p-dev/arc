---
name: docs-infra
parent: docs-core
description: "The docs-as-code pipeline's hard parts — making Vale, link-check, tested samples, and versioning survive a real repo instead of flaking the build."
metadata: {"openclaw": {"emoji": "⚙️", "always": false}}
disable-model-invocation: true
---

# Docs infra

docs-core already establishes the stance (docs are code, stale is a failed build, errors block / style warns). This is the part that bites once it's live: a naive pipeline flakes, drowns writers in noise, or grinds clones to a halt. The non-obvious calls below are what keep it usable.

## Vale on an existing docset, not a greenfield one

- **Three tiers, not two.** `error` blocks merge; `warning` comments; `suggestion` shows in the writer's editor *only* and never runs in CI. Park any rule that demands a page rewrite at `suggestion` so it can't block unrelated PRs — promote it section by section later. The two-tier "error/warning" framing breaks the day you turn Vale on over thousands of legacy pages.
- **Lint the diff, not the tree.** Run Vale against `git diff` changed files in CI. Linting the whole docset on every PR means an old violation in a file you didn't touch fails your build — the fastest way to get writers to disable Vale.
- **A house Vocab is the real config.** Import a base (Google/Microsoft) but the work is `styles/Vocab/<name>/accept.txt`: product names, CLI flags, camelCase identifiers, acronyms. Most "false positives" are spelling/capitalization rules hitting your own nouns. Regex filters in the base (Elastic's are a good model) kill the rest. Resist disabling a rule wholesale to silence one noun.

## Link-checking flakes by default — design for it

External links rate-limit you and report as broken. With **lychee**: `--accept 200,429` (429 is rate-limiting, not a dead link), `--max-retries 0` (retries amplify concurrency and make it worse), and lower `--max-concurrency`. Pass `GITHUB_TOKEN` so GitHub links don't 403 under the runner's shared IP. Cache results (`--cache --max-cache-age 12h`) but `--cache-exclude-status 429,500..502` so transient failures aren't memoized as good. Run **internal** links on every PR (fast, deterministic); run **external** on a schedule (nightly/weekly), never as a blocking PR gate.

## Tested samples means extracted, not inline

The thing that actually works: lift each example into a standalone, runnable file (with real setup/teardown), test *that* in CI, and re-inject the marked region into the page via snippet tags (Bluehawk `:snippet-start:`, Mintlify/MDX includes). Testing fenced blocks in place fails because inline snippets are partial — no imports, no fixtures. The extraction friction is the whole reason teams skip this; once a sample lives as code, an API change breaks the test and the doc can't lie. Wire a test failure to open a ticket, not just redden CI.

## Versioning: copy-on-version doesn't scale

Frameworks (Docusaurus et al.) version by copying the entire content tree. Past ~10 versions, fresh clones and build times degrade badly. Keep the number of *actively built* versions small; freeze old ones as immutable deploy snapshots (Netlify/Jamstack URLs) and link them as external archives — the pattern Jest and Docusaurus use on their own sites. Regenerate spec-driven reference (see `docs-reference`) per version in the same pipeline so a version is never hand-patched.

Go deeper: lychee rate-limit docs (lychee.cli.rs/troubleshooting/rate-limits); LangChain "How We Made Our Docs Test Themselves" (langchain.com/blog/our-docs-test-themselves).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
