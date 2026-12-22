> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Ask for the browser slot before any browser use, even one shot

Date: 2026-10-14. Source: cards coordinator session.

The orchestrator runs one browser at a time across all sessions to keep WSL load down. "dev-host is free for tests" after a deploy window frees dev-host, not the browser slot. The cards coordinator ran a quick `lc.mjs` shot while the orchestrator's own UI check was driving Chrome, and was asked to stop doing that.

**Why:** two headless Chromes at once load WSL enough to slow every session's tests and make shots flaky.

**How to apply:** before any `lc.mjs`, steering `round.sh start`/`rerun`, gallery shooter or Playwright run, ask the orchestrator for the browser slot and wait for its go, then tell it when Chrome is closed.

## Current retrieval

- an internal note
