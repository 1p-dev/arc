# Release v4.0.14: what the battery caught, and how to read a release battery that comes back red

Dated 2026-10-28. Written by the orchestrator session that cut the release.

## What happened

- dev-host, dev.example.com and staging-host were deployed at `695ca4f797` on 2026-10-27 22:03 UTC; the tag is on `30365c8ad2`. The release battery (40581617702, build-host runners) came back with 14 red lanes. None was a product fault: every fix changed tests or the CI script, so the deployed hosts and the tag stood.
- Most of the reds came from sessions that landed product changes without running the tests that pin the old behaviour: AGENT NAMES (about 27 tests across runtime-gateway, platform unit, the approval question and the one-owner guard), the 3D viewer (a `@/` import in a UI file the runtime imports; a CSP test that read the first `connect-src` in the file, which became the worker's) and TODOs (the chat page loading two of the cards' motion helpers; the `todo` tool's description pin).
- One real fixture race: the MCP harness journey reserved a port with `listen(0)`, freed it, and a flowdown bridge on an ephemeral port took it before the gateway bound it (405). Ports for that fixture now come from 20000 to 29999, below the kernel's ephemeral range and the test-utils port blocks.
- Two timing checks (concurrency sampler, compaction event loop) and three timeouts were build-host load: the battery ran while the build-host built and deployed three hosts.

## Lessons

- A release battery runs on the tagged sha, so `gh run rerun` of a lane fixed on main runs the old code and fails again. Re-run only the lanes that timed out or were load; verify the fixed ones locally under the test-runner lock.
- A run takes one re-run attempt at a time: re-run timed-out lanes one job at a time (`gh run rerun <run> --job <id>`), waiting for each attempt to finish.
- Lane logs are artefacts (`battery-log-<lane>`), not the job log: `gh run download <run> -D <dir>`, then grep for ` FAIL `, `×` and `::error`.
- Don't start a release battery while the build-host is building or deploying; the load turns timing checks red and lanes time out.
- When no other session is running, the orchestrator fixes the other sessions' stale tests itself. Three forks, each with its own files, worked well; give each one the lock command and the files it must not touch.
- A change that moves where a value lives (here, names from the registration to contact cards) should run `npx vitest related` on the product files before it lands; that would have caught most of this battery.
