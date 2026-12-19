# Git hooks

Tracked hooks for this repo. They are not active until you point your clone at
them (Git keeps hooks out of version control by default).

## Install (once per clone)

```sh
sh scripts/install-git-hooks.sh
```

This sets `core.hooksPath` in your local `.git/config` to this folder. Because
the hook logic lives in tracked files, you get updates automatically on pull, no
re-install needed.

## What the pre-commit hook does

The hook is a single gate that runs three steps in order:

1. **Secret / PII scan** (`scripts/secret-scan.mjs`) against your **staged added lines**. Blocks the commit on a likely secret, access key, private key, credentialed URL, or email address. It only looks at the lines you are adding, so the existing codebase never trips it and there is no baseline to maintain.
2. **Identity / public-boundary scan** (`scripts/identity-scan.mjs`) against your **staged added lines** (`--staged --public-only`). Blocks operator machine paths, private Arc division IDs, stale `engram/` paths, shipped-skill operator names, and any private literals loaded from an untracked local rules file (`.local/identity-scan-rules.json`, `~/.config/arc/identity-scan-rules.json`, or `IDENTITY_SCAN_RULES`). Public config and reason-bearing allowlists live in [`.identity-scan.json`](../../.identity-scan.json); exact private hostnames, server IPs, emails, surnames, and customer names are never committed there.
3. **Lint + format** by delegating to `runtime/git-hooks/pre-commit`. This step runs only once its helper scripts (`scripts/pre-commit/*`) are present, so a half-landed setup never blocks commits. They are not there today: the helpers sit in `runtime/scripts/pre-commit/`, not `scripts/pre-commit/`, so this step is dormant and only the secret and identity scans run.

All steps run from one `core.hooksPath` (this folder), so the scans and the lint/format checks coexist instead of fighting over the hook path.

Secret detectors include: AWS, Google, GitHub, Slack, Stripe, Anthropic
(`sk-ant-`), OpenAI, npm and SendGrid keys; private-key blocks; JWTs; URLs with
embedded credentials; a generic `keyword = high-entropy-value` rule; and emails
(PII).

Run it by hand:

```sh
node scripts/secret-scan.mjs                      # scan staged changes
node scripts/secret-scan.mjs --range main..HEAD   # the lines each commit in a range adds
node scripts/secret-scan.mjs --all                # audit every tracked file

node scripts/identity-scan.mjs                                 # scan staged changes
node scripts/identity-scan.mjs --range main..HEAD --public-only # scan a commit range + messages
node scripts/identity-scan.mjs --all --public-only             # audit every public-bound tracked file
node scripts/identity-scan.mjs --history --rules <file>        # audit all git history blobs + commits
```

The secret scan runs here, on commit: a commit that fails it is blocked, so install the hooks in every clone (`sh scripts/install-git-hooks.sh`). Once the repository is public, it also runs in GitHub Actions (`.github/workflows/pr-check-public.yml`, before any install) over the lines each commit in a pull request or a push to main adds, with the scanner and allowlist taken from the pull request's base and `--hide-values` keeping found values out of the log. The identity scan also runs in GitHub Actions (`.github/workflows/identity-scan.yml`) on pull requests. The `--range` form also audits a span of history by hand.

## Whitelisting a false positive

For secrets, edit [`.secret-scan.json`](../../.secret-scan.json) at the repo root, or use an inline pragma. For identity hits, edit [`.identity-scan.json`](../../.identity-scan.json) (every allowlist entry requires a `reason` of at least 8 characters, and `allowlist.patterns` must scope to named `rules`), or add `identity-scan-ok: <reason>` (at least 8 characters; clears only public rules that allow inline pragmas and never bypasses external private rules or rules with `pragmaBypass: false`). Text-based scanning guards against accidental leaks; deliberate evasion (Unicode look-alikes, base64 encoding, cross-line splits) is out of scope. Four layers for secrets, in order of preference:

1. **Inline pragma** for a one-off: add `secret-scan-ok` (or `pii-ok` for an
   email) anywhere on the same line.
2. **Fingerprint** for one specific finding: the scanner prints a
   `fingerprint=...`; add it to `allowFingerprints`. This silences that exact
   value in that exact file only.
3. **File glob**: add a path to `allowFiles` to skip a whole file (e.g. test
   fixtures). Supports `*`, `**` and `?`.
4. **Email / domain / pattern**: add to `allowedEmails`, `allowedEmailDomains`,
   `allowStrings` (exact match) or `allowPatterns` (regex).

Tunables: `entropyThreshold` and `minSecretLength` control the generic rule;
set `scanEmails` to `false` to turn off email detection entirely.

## Bypass in an emergency

Public CI scans the lines each pull request and push to main adds once the repository is public, but nothing scans a commit before it is pushed except the hook. Bypass only in an emergency, and run `--range` over the commits afterwards:

```sh
SECRET_SCAN_DISABLE=1 git commit ...
IDENTITY_SCAN_DISABLE=1 git commit ...
git commit --no-verify
```
