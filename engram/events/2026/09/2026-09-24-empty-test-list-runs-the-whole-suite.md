> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# An empty test list runs the whole unit suite, and the scratchpad does not survive a restart

On 2026-09-24 lane {L3} of the models-jsonc round ran the full runtime unit suite on the shared box for about 18 minutes without meaning to.

## What happened

- The lane ran `heavy.sh "..." -- pnpm test -- $(cat <scratchpad>/importers.txt)` in the background. The list named 32 test files.
- The file had gone by the time the command expanded it. The session scratchpad lives under `/tmp`, and a WSL restart earlier that day had emptied it. Other lanes of the same parent session also write there.
- `$(cat missing-file)` expands to nothing, so the command became `pnpm test --`. The wrapper (`scripts/test-parallel.mjs`) read that as "run everything" and started `vitest run --config vitest.unit.config.ts --maxWorkers 4` over the whole unit suite. It printed only a `cat: No such file or directory` line, and nothing else looked wrong.
- The lane found it while checking the machine's load (11 on 6 cores). It killed only its own two process groups and their parent, identified by the lane's own heavy.sh label on the command line.

## How to avoid it

- Check a file list before using it, and stop if it is empty: `[ -s "$list" ] || { echo "empty list: $list"; exit 1; }`.
- Name the files on the command line where you can, with `npx vitest run <files>` or `pnpm test -- <files>`. Neither protects you from an empty expansion: `npx vitest run` with no files also runs everything its config matches. The guard above is what prevents it.
- Keep working files (test lists, comparison scripts, run logs) in the round directory, for example `.local/orchestration/<round>/lanes/<lane>-scratch/`. `/tmp` does not survive a WSL restart, and the session scratchpad is shared by every subagent of one parent session.
- When a backgrounded run seems slow, look at its command line (`ps -eo pid,pgid,etime,args`) before waiting longer. A test run with no file list after `--` is the signature.

Both rules were added to the models-jsonc round's stage 2 common brief and PLAN.md by the coordinator {f3e} the same day.

## Current retrieval

- an internal note
- an internal note
