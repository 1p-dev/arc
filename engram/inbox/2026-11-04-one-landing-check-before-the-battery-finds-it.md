# One landing check, before the battery finds it

Dated 2026-11-04. The v4.0.18 tag battery (run 41521990877) failed on six checks across four lanes, none of them flaky and all of them new code landed unchecked: the backup census and `config:docs:check` had not heard of the `signedRequests` config key (de01357de0), the message-log guard read a boolean log field called `partial` in the new browser logs as message content, the pinned tool list lacked `signed_request`, and two lint errors sat in new test files. Fixed in 086fff28ab to 727eabbf7d; `signedRequests` is secret in the census, so it moves with a backup only when secrets are ticked (operator). All five lanes and slices passed at that head (run 41726226955). A "Re-run failed jobs" on the tag's own run would have tested the old commit and failed the same way, so that run stays red.

The AGENTS.md bullet asking for `check:boundaries` and "the walking test for what you added" had not stopped this: a list to remember is easy to skip, and these tests are invisible to `vitest related`. The operator ruled out a hook on every commit as overkill and a nightly battery as unwanted, and chose one command before landing: `scripts/check-landing.sh <paths>`.

- It runs lint on the paths, `check:boundaries`, the tests `scripts/lane-scope.py`'s reference, walker and rooted rules select for them (the battery's own rules, about 40 runtime and 10 platform tests for a source file), the changed test files, and two pins that see the agent tool list through an import and so are invisible to those rules. About 6.5 minutes for a runtime file. It takes the test-runner lock itself.
- `vitest related` was in the first version and came out: on one browser file, under the tool barrel, it selected most of the runtime and held the shared lock for 48 minutes before it was stopped. Each step now stops at 15 minutes. The related tests stay the agent's own step.
- Prose is dropped first, by lane-scope's own list: its reference rule reads a mention of `AGENTS.md`, also a workspace file's name, as a reason to run 60 tests.
- Replayed in a throwaway worktree at 26e6957efa, the commit before the fixes, it failed on all six. Its one other failure, `onboard-status-cutover`, was the worktree having no runtime build.

Left open: it depends on agents running it. If reds of this kind keep landing, the next lever is making it cheaper, not louder.
