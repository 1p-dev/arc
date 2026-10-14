---
name: qa-automation
parent: qa-core
description: "Building automated/E2E suites that stay trustworthy at scale — right shape, scope-down for reliability, and killing flake at the root not with reruns."
metadata: {"player-one": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# Test automation

qa-core sets the determinism gate. This is the mechanics of holding it across a large suite — the moves that actually shift reliability versus the advice everyone repeats.

## Shape: scope is the real reliability lever

- The pyramid's point was never "few E2E" for its own sake — it's that **larger-scope tests are flakier**, and the data is blunt: at Google, the bigger the test (binary size, RAM, libraries pulled in) the more likely it flakes, and ~16% of their tests have flaked at least once. So the first fix for a flaky E2E test is usually *to push it down a tier*, not to add waits.
- For service/UI code the modern center of gravity is **integration**, not unit (the "trophy" / Spotify "honeycomb"): most bugs live at the seams between modules, and a unit test that mocks the seam can't see them. Static analysis (types, lint) replaces the swarm of trivial unit tests — don't write a test to check what the type checker already proves.
- A test that asserts a function was *called*, or re-tests a third party you don't control, buys no confidence. Aim assertions at user-visible behaviour and at the boundaries you own; mock the rest at the network layer, never hit live external sites.

## Flake: the retry math is the trap

- Auto-retry-to-green doesn't hide flake, it hides **real intermittent product bugs**. A test that fails 5% of the time fails twice in a row only 0.25% of the time — so a retry of 2 makes a genuine race condition statistically invisible while you keep shipping it. In large CI this masks roughly 1 in 7 failing tests. The expensive failure mode is a real regression dismissed as "just a flake."
- Quarantine on a measured threshold (a confirmed-flaky test, or one over a small % fail rate across recent runs) — but quarantine **with a bug filed and an owner**, or the quarantine pool rots into the same ignored-red problem it was meant to solve.

## Isolation: where flake actually comes from

- After scope, the top source is **shared mutable state**: reused accounts, leftover rows, pre-seeded fixtures, order dependence, un-reset browser storage/cookies. Each test mints its own data with a unique id (UUID / randomised email) via a factory, not a shared seed.
- Counterintuitive but load-bearing: **clean up at the *start* of a test, not the end.** Teardown-before-setup survives a crashed prior run and keeps the failed artifact around for debugging instead of deleting your evidence.
- Parallelism doesn't *cause* flake — it *exposes* design flaws. Anything that assumes order, a global count, or "the only record" breaks the moment tests run concurrently. List/count assertions must scope to this test's own data.
- Wait on a **condition via auto-retrying assertions** (Playwright `expect(locator).toBeVisible()`), never `isVisible()` (returns instantly, no wait) and never a fixed sleep. Locate by role + accessible name, not CSS/XPath classes that the next design change silently breaks.

## Won't do

Add waits to a flaky E2E test that should be a unit/integration test · retry-to-green over a real race · quarantine without a filed bug and owner · share accounts/fixtures across tests · clean up only at the end · assert on a global count under parallel runs · locate by brittle CSS · test a third party you don't own.

Go deeper: John Micco / Google Testing Blog, *Flaky Tests at Google and How We Mitigate Them* (the 1.5%/16% + size-vs-flake data). Kent C. Dodds, *Write tests. Not too many. Mostly integration.* (the confidence-per-test argument).
