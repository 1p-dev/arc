> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Grades landed and published; a dispatched run's head_sha is not what it tested

2026-09-26: the global and provider grades set is on main at cc91023cf (catalogue revision 167), deployed to dev-host and published at models.1p.dev (models-publish run 36198108099, signature verified). The last full battery, 36195899517, tested exactly that sha. The rules for writing grades, speed sources, billing and maker-reported fills live in dev-skills/models-runbook, not here.

What caught us out:
- **A battery run's `head_sha` is main's head at dispatch, not the ref it tested.** `gh workflow run battery.yml --ref main -f ref=lane/x` shows `head_sha` = main, so a red lane run reads as a red main. Run 36191367029 showed main's head, but it tested lane/cs-header-once, whose own commit broke tc-runtime. To learn what a run tested, look at the `ref` input or the lanes job's "Resolve the ref to one sha" step (logs only after the run ends), or at which commit touches the failing file.
- **Deploy a sha CI has checked, not main's head.** second-dev-host was deployed from main's head seconds after a rebased landing, before any run named that exact sha. It was covered after the fact (36188908498 on the same commits before the rebase, then 36192684668 with it as an ancestor), but pinning the tested sha avoids the question.
- **Rebasing a tested stack onto a moved main:** fine without a rerun when main's new commits share no files with the stack (`comm -12` on the two `--name-only` diffs). Say so when landing, because no run will name the pushed sha.
- **Speed scale:** `round(10 - (5/3)·log2 s)` gives 0 only over about 52 s (log2 s > 5.7), not 48 s. The runbook and NEED_SPEED_FLOOR's comment had the wrong figure until cc91023cf.
- **Catalogue comments state the reason, never who ruled.** Coordinator and lane handles mean nothing to a later reader. 1a38adf64 and 80a189ab1 removed them from the catalogue. Other lanes' fixture names (player-one-fixture-l2 to l17, am) still carry handles, a follow-up.

## Current retrieval

- an internal note
- an internal note
