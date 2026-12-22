> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Scheduled tasks at fixed clock times, by rules: the `times` schedule (2026-09-27)

Lane `{cronmulti}` for `{a80}`, branch `lane/cron-multi-times` from `50542317289a`.

The operator approved the goal: one scheduled task that runs at several clock times, optionally on chosen weekdays, in a timezone, supported by the UI editor and by the agents' cron tool.

The shape then changed before landing, on a later operator ruling: "a job must hold SEVERAL rules, each with its own days and times, e.g. every Monday at 14:00 and 16:00, plus every Thursday at 13:00 and 20:00, so people don't have to clone jobs." A single times list plus one days filter could not say that: it would give both days all four times.

## What exists now

- **Schedule kind.** `{kind:"times", rules:[{days?:["mon"], times:["14:00","16:00"]}, ...], tz?}` joins `at`, `every` and `cron`.
  - There are 1 to 24 rules, kept in the order given, with exact repeats dropped.
  - Each rule has 1 to 24 times in 24-hour `HH:MM`, stored unique and sorted.
  - `days` is `mon` to `sun` in week order, and leaving it out means every day.
  - `tz` is an IANA name. Without one the schedule runs in the runtime's timezone, as a tz-less `cron` does.
  - There is no stagger and no anchor.
  - The flat `{times, days}` shape (the first cut on this branch) is accepted on input as one rule and never stored.
- **One owner.** `runtime/src/cron/times.ts` owns the vocabulary (`CRON_WEEKDAYS`, `CRON_TIMES_MAX`, `CRON_TIMES_RULES_MAX`, `CRON_TIME_OF_DAY_PATTERN`). The wire schema (`gateway/protocol/schema/cron.ts`, where the stored form is `rules` only), `cron/normalize.ts`, the service (`createJob`, `applyJobPatch`, so a backup restore too) and the evaluator all read from it. It has three parts:
  - `coerceCronTimesSchedule` is lenient. It accepts `"8:00"`, one comma string of times, ISO weekday numbers 1 to 7 (Monday = 1), any case of `mon`, and the flat shape. It sorts and dedupes, and turns all seven days into no filter.
  - `describeCronTimesScheduleProblem` is strict. It returns one sentence naming the fix, with a path such as `schedule.rules[1].times: "25:00" is not a time of day`.
  - `normalizeCronTimesSchedule` runs both.
- **Evaluator.** `cronTimesPatterns` compiles each rule into one croner pattern per distinct minute: a Monday rule of 14:00 and 16:00 is `0 14,16 * * 1`, with Sunday as 0. `computeNextRunAtMs` takes the minimum over all patterns and `computePreviousRunAtMs` the maximum, so DST is croner's:
  - Europe/London, 29 March 2026: the non-existent 01:30 fires once, at 02:30 BST.
  - 25 October 2026: the doubled 01:30 fires once.
  - A rule's times move with the clock change. Monday 14:00 is 13:00Z before 25 October and 14:00Z after.
  - A stored schedule is read back through the normalizer, so a hand-edited `jobs.json` still runs. One that cannot be read throws `invalid times schedule: ...` into the schedule-error counter.
- **Wall-clock handling.** `isWallClockSchedule` (cron or times) gives both kinds the same timer treatment:
  - the refire floor;
  - "never" meaning disable;
  - one catch-up replay after downtime.
- **Gateway.** `cron.add` and `cron.update` refuse a bad `times` schedule before ajv does, in that one sentence. Left to ajv, the schedule union answered with complaints from all four branches.
- **Cron tool.** The description gives the `rules` shape and a worked two-rule example, and it says "never several jobs or clones for one task". A test parses that example and passes it through `validateCronAddParams`. `reschedule-self` takes `{rules, tz?}`, or one rule inline as `{times, days?}`, still exactly one of every / at / cron / rules.
- **UI.** The Times tab comes first of four:
  - rule rows, each a group named "Rule N", with weekday toggles (a shadcn ToggleGroup, `type="multiple"`, whose items are buttons with `aria-pressed`) and a list of time inputs;
  - Add time and Remove time within a row, and Add rule and Remove rule for the rows (the last time and the last rule cannot be removed);
  - one timezone field shared with the Cron tab (`cronTz`).
  
  The form holds `timesRules: {days, times}[]`, where all seven days means every day. A new row starts with no day picked, so saving asks for one. The row summary is built in the browser's locale, for example "Mon 14:00 and 16:00; Thu 13:00 and 20:00". The save-only-when-changed rule (v0.3.266) compares the schedule as stored.

## Skills changed

- `cron-scheduling`: a schedule-kind table and the one-task-one-job rule with rules, in place of the first cut's single bullet.
- `cron-self-manage`: reschedule-self takes `{rules}`.
- `ui-cron`: the rules editor, and adding a rule to the existing job rather than creating a second one.
- `work-router`: a CRON signal and "one task is one scheduled task however many times or days".
- `things-we-can-do`: a capability example.
- `heal-scan-evidence`: the jobs.json field list.
- `schedule-router`: tz for `times`.
- `docs/technical/subsystems/scheduling.md`.

No nano skill needed a change: none says anything the rules now contradict.

## Traps

- ICU spaces a weekday range with thin spaces (`Mon – Fri`), so an assertion against a typed `"Mon – Fri"` fails with two strings that print identically. Normalise `\s` in the test.
- A Python `s.index("export function describeCronTimesSchedule")` matched `describeCronTimesScheduleProblem` first and truncated the file. Match on the full signature.
- UI type check without a whole-project `tsc`: run `OXLINT_TSGOLINT_PATH=$(readlink -f ../runtime/node_modules/.bin/tsgolint) ../runtime/node_modules/.bin/oxlint --type-aware --type-check <files>` from `ui/`. Without the variable, oxlint says "Failed to find tsgolint executable". A planted TS2322 proved it reports type errors.
- The CI battery workflow's concurrency group is `battery-<ref>` with cancel-in-progress. A second dispatch on the same sha cancels the first, which then reads `cancelled` with every job green. Wait for one run to conclude before the next.

## Not done, on purpose

- There are no CLI flags for `times`. `1p cron list` shows the rules.
- Presets and the new-job default stay `cron`.
- The UI keeps its own copy of the weekday list and the two limits with no parity pin, since cron is not a canon domain. The copy names its owner.

## Current retrieval

- [scheduling and webhooks](../../../concepts/projects/scheduling-and-webhooks.md)
- [automations runtime](../../../concepts/projects/automations-runtime.md)
