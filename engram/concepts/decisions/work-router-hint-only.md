---
created: 2026-05-11
updated: 2026-05-11
---
# Work Router Hint-Only

`work-router` should not be force-loaded for main and coordinator. It is useful for non-trivial routing, but at roughly 23 KB on disk it dominated the main prompt and was irrelevant to many pure question, lookup, or continuation turns.

## Decision

Remove `work-router` from force-loaded defaults and keep it hinted. Small nano pointers, such as the main-agent flow line that says to load `work-router` for real work, should trigger `skills_load` when needed.

Force-load is for the operating contract that must be present every turn: identity, loop, save rules, security, and small routing pointers. Large skills relevant only on a subset of turns should be hinted or discoverable.

## Verification Target

After redeploy, capture main's prompt with `tests/capture-prompt.mjs`. Expected drop was roughly from 37k input tokens to 22k input tokens.

## History

- 2026-05-11: Prompt capture showed `# Work Router` was about 41 percent of the main prompt, so it was demoted from force-load to hint-only.
