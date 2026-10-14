---
name: security-code-review
parent: security-core
description: Source-to-sink taint tracing, SAST triage, and false-positive culling field notes — proving reachability, not pattern-matching.
metadata: {"player-one": {"emoji": "🔍", "always": false}}
disable-model-invocation: true
---

# Secure code review & SAST triage

security-core owns the four questions and source→sink. This is the triage bench: what scanners miss, what they over-report, and how to prove a finding before you file it.

## The triage default is "prove exploitable," not "looks scary"
Commercial SAST runs at ~18-36% precision — assume 2 of every 3 raw findings are noise. A finding is real only when you can name all three: an attacker-controlled **source** (HTTP param, file upload, queue/webhook payload, deeplink/Intent, deserialized field — NOT a config value or another internal service), an unsanitized **path** to the sink, and a **sink** that does something dangerous with it. Missing any one → downgrade or cull. Reachability ≠ exploitability: code behind an auth boundary, fed only trusted input, or guarded by an allowlist on the path is reachable but not attackable. Check in this order: source trust → path sanitizers → sink danger. Most culls happen at step 1.

## Where scanners are blind (your job, not theirs)
- **Cross-boundary flow.** Taint dies at component/framework edges: request→DB→later read (second-order/stored injection), data passed via Intent/queue/event between handlers, framework "magic" routing and ORM sinks the engine doesn't model. Each half looks harmless alone. Trace these by hand.
- **Opaque-function over-taint (the #1 FP source).** Taint engines assume any function given tainted input returns tainted output. A real sanitizer the tool doesn't recognize → false-positive flood (e.g. a custom `LogSanitizer` causing ~128 phantom CRLF alerts). When triaging, ask "did something on the path neutralize this for *this* sink class?"
- **Partial sanitization.** A single tainted/clean flag is wrong: `split()` strips a path-traversal flag but leaves the XSS flag; a length check or numeric coercion kills some sinks, not others. CodeQL flow-states / Semgrep per-sink sanitizers exist precisely because "sanitized" is per-vulnerability-class, never global. A value can be safe for SQL and live for SSRF at the same time.

## Culling false positives fast
- Tune the tool, don't suppress findings one by one: register real sanitizers, and set `taint_assume_safe_booleans` / `taint_assume_safe_numbers` / `taint_assume_safe_functions` (Semgrep) so booleans/ints/known-safe calls stop carrying taint.
- A sanitizer on the path that handles the sink's class → false positive. A sanitizer for a *different* class → still live.
- Source is internal/trusted-only, or sink data is structurally constrained (enum, validated `[a-zA-Z_]+`, parameterized) → not exploitable.
- Same root cause at N sink sites → one finding; dedup before filing.

## Reviewing a diff vs the codebase
On a PR, the new sink or new source is the event — but the matching half often already exists in the tree, so the diff alone won't show the vuln. Check what the added code now reaches (new route exposing an old sink) or what now reaches it (new source feeding an existing sink). Prioritize: auth/authz changes, crypto, deserialization, anything building a query/command/path/URL from a request. File findings with a concrete source→sink path and the input that triggers it — a path you can't trace is a hypothesis, not a finding.

Go deeper: GitHub CodeQL "Using flow state for precise data flow analysis"; Trail of Bits Testing Handbook (appsec.guide) Semgrep taint-mode chapter.
