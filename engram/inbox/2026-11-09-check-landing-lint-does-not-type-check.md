# check-landing's lint step does not type-check (2026-11-09)

The dev-host deploy of `ac3f6c3ad4` stopped at the host's `tsgo` type check, so nothing was installed. The cause was a type error in a new test file, `runtime/src/agents/auto-model/work-routes.test.ts`: a spread of the `ResolvedRoute` union cannot narrow to a capability route. `scripts/check-landing.sh` had passed the same change.

The landing check's lint step runs `npx oxlint --type-aware` on the changed files (line 262), not `--type-check`. Type-aware lint rules run, but compiler errors are not reported. The whole-package type check is deliberately left out of the script as too heavy for the dev box. `oxlint --type-aware --type-check <files>` on the changed files is cheap, and it reports the error.

Fixed the same day: the landing check's lint step now passes `--type-check`. The testing-runner dev-skill and `runtime/AGENTS.md` now name the same command, `oxlint --type-aware --type-check <files>`, tests included. Run it again after the last file is written. The test was fixed in `f20e8170f8`.
