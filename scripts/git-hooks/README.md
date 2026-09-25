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

The hook is a single gate that runs two steps in order:

1. **Secret / PII scan** (`scripts/secret-scan.mjs`) against your **staged added
   lines**. Blocks the commit on a likely secret, access key, private key,
   credentialed URL, or email address. It only looks at the lines you are
   adding, so the existing codebase never trips it and there is no baseline to
   maintain.
2. **Lint + format** by delegating to `runtime/git-hooks/pre-commit`. This step
   runs only once its helper scripts (`scripts/pre-commit/*`) are present, so a
   half-landed setup never blocks commits; it activates automatically when those
   land.

Both steps run from one `core.hooksPath` (this folder), so the secret scan and
the lint/format checks coexist instead of fighting over the hook path.

Secret detectors include: AWS, Google, GitHub, Slack, Stripe, Anthropic
(`sk-ant-`), OpenAI, npm and SendGrid keys; private-key blocks; JWTs; URLs with
embedded credentials; a generic `keyword = high-entropy-value` rule; and emails
(PII).

Run it by hand:

```sh
node scripts/secret-scan.mjs                      # scan staged changes
node scripts/secret-scan.mjs --range main..HEAD   # the lines each commit in a range adds
node scripts/secret-scan.mjs --all                # audit every tracked file
```

CI runs the `--range` form on every push to main and every pull request ([`secret-scan.yml`](../../.github/workflows/secret-scan.yml)), with the same allowlist, so a commit made with the hook off is still read.

## Whitelisting a false positive

Edit [`.secret-scan.json`](../../.secret-scan.json) at the repo root, or use an
inline pragma. Four layers, in order of preference:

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

Hooks are advisory and can be skipped, which is why the same scan also runs in CI (above):

```sh
SECRET_SCAN_DISABLE=1 git commit ...
git commit --no-verify
```
