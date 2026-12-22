---
created: 2026-08-21
updated: 2026-09-06
---

# A check that answers about a subset reads exactly like a check that answers about the whole

> **A check that was run in a way which could not produce the failure it was meant to detect is not evidence.**

## September extensions

The same failure recurred in release and runtime work. A tracked-files census
cannot see ignored generated sources; a literal grep cannot prove the absence
of dynamically registered routes; a source deletion needs a comparison against
what the retired twin gained after it was declared dead. A check on a deployed
surface must identify the actual process/artifact and use the shipped command
line, not a hand-written approximation.

For a bounded result cap, source accounting is part of the answer: a source
that produced rows but lost interleaving or deduplication must be reported as
trimmed, not confused with no match. A test suite is a gate only when its lane
actually runs; a green battery does not cover a linter or typecheck omitted from
the lane list. Finally, a blocked event loop inflates every awaited wall-clock
span in its window: isolate a no-await candidate before naming the longest
reported duration as the cause.

Everything below reduces to that sentence. It was stated by the lane that had suffered two instances of it in one day, and by then it had already been arrived at independently by five others.

The most transferable finding of the 2026-08-19 to 2026-08-22 round. Nine instances on the first day, from seven sessions, all producing the same artefact: a check that ran to completion, printed the format it always prints, and was pointed at less than the thing it was believed to cover. Two dozen more followed over the next two days, in shapes different enough that people who had read this file still walked into them.

Nothing in the output says "of 317". Nothing says "this config excludes the file you just wrote". That is what makes the family expensive: **the failure is invisible at exactly the moment it is trusted.**

**Why it is always somebody else who catches it, and why that is not about care.** Of the failures recorded here, near enough all were found by a second reader rather than by the author, and the pattern held on 2026-08-22 for five in one day. That is a fact about **position**, not diligence: **an instrument encodes the question its author was already asking, so its author is the one person who cannot see the question it cannot ask.** The `head -20` looked like the whole type to the person who wrote the command precisely because they had asked for the type. The poller printing "unchanged" was written by someone watching for a change.

Everything constructive in this file follows from that. It is why probes go to lanes that did not write them, why the author of a gate does not certify its honesty, and why the remedies are all versions of one instruction: **make the second look cheap.** Naming the invocation, printing the count, seeding the search with a known positive and stamping the range are not disciplines for the author's benefit. They are what lets the next reader check in seconds what would otherwise take them an hour, and the next reader is the one who can see it.

The document is organised by **shape** rather than by date, because the shapes are what transfer. Every instance in it is real and is kept, including several that are the only record of a specific trap.

---

## The shape it is named for: an answer about a subset

All from 2026-08-21.

| the check                                                 | what it actually covered                                                  | what was claimed                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| `tsc --noEmit -p tsconfig.json`                           | not the test file just written; the gate runs `tsc -b`, which was red     | "tsc clean"                                        |
| `vitest run src/test/`                                    | 299 files; the UI suite is 317 (colocated tests live outside `src/test/`) | "full UI suite, 1993/1993"                         |
| `gh issue list` with no explicit limit                    | the default page                                                          | an open-issue count, quoted to the operator, wrong |
| a store migration keyed on the recorded version           | nothing, because the version had already been stamped                     | "the migration works"                              |
| a fix asserted through the one reader it changed          | the author's own half                                                     | "verified"                                         |
| `registerAgentRunContext` merging a hard-coded field list | the known fields; a newly registered field silently no-ops                | "the field is registered"                          |
| the dev-fake fault injector                               | failures before first output only                                         | "we tested the mid-stream case"                    |
| a duration-formatter consolidation                        | the one copy the author knew about                                        | "consolidated" (there were six)                    |
| an offered cross-check reading `models.list`              | a different array from the `onboard.status` rows under test               | would have produced agreement, and taught nothing  |
| `session_index.list` with `limit: 400` (2026-08-22)       | 400 of 5,138 rows, under 8%                                               | "not in the index, nothing to delete"              |

**The counts move.** On the same evening the UI suite read 299 of 317, then 300 of 318, then 305 of 325, each true when measured. The gap is structural; the numbers are not. Measure rather than quote.

**The hardest form of it is an enumeration**, because enumerations read as complete. 2026-08-22: a check was declared unrunnable on the grounds that `AgentConfig` has no `tools` property, evidenced by a list of its properties. **Every entry was correct**, and the missing one was `tools`.

The mechanism, from its author afterwards, is nastier than a partial list: the command ended `| head -20`, so it returned **exactly twenty lines** and `tools` was the thirty-third. **A round number reads as a whole answer.** Nothing distinguishes a truncation that stopped at twenty from a type that has twenty properties, and the reader had no reason to ask which they were holding. A second reader then reinterpreted the check as being about the _global_ allowlist, which exists, and concluded it was too invasive to run — so a one-agent check was two readings away from being recorded as impossible. It was settled by reading the consumer rather than the type: `requiredRuntimeToolNames` resolves `resolveAgentConfig(cfg, agentId)?.tools`, naming the property and its scope in one line.

The corroborating search had the same shape and looked independent: thirty-five `agents/*/agent.json` files, zero with a `tools` key. True, and it answers a different question — **nobody uses it** is not **it does not exist**, and for a check whose whole job is to _write_ that key, the absence was the precondition rather than the refutation.

Two later instances of the same shape, kept here because they are subset failures rather than anything more exotic:

- 2026-08-22, "repo-wide tsgo is 0" that was `cd runtime && pnpm tsgo`: a real command over one of three packages, described as the repository. The reporter later named it as the same trap arrived at differently: one instance counted errors in output from a command that never ran; this one ran a real command over a third of the repo and described its scope wrongly.
- 2026-08-22, "the branch is not on origin" from reading the last eight commits: the commit was twenty-one back. The report it should have been checked against had been written to a file in the repo root instead of the round log, so the coordinator answered the whole question from the visible tail of two sources.

---

## Shape 1: the check that could not fail

The purest form. The command ran, exited 0, printed something reassuring, and had no path by which it could have said otherwise.

### The command that never ran

- `pnpm tsgo` in a package with no such script: the command cannot report an error because it never ran, so the count could only come out zero.
- 2026-08-22, `pnpm tsgo 2>&1 | grep -c "error TS"` in a package that has no `tsgo` script: the output was "Command not found", the grep counted zero in it, and zero was reported as "0 errors in both packages". **A missing command counted as a clean typecheck.** The author's rule afterwards: a count is only evidence if the same command can produce a non-zero; run a new check against a known-bad state once before trusting its first green, and name the script and the file count in the report, not the number alone.
- 2026-08-22, `npx tsgo` in `plugin/`: the binary is not there, npx 404s looking for it on the registry, and **the command exits 0**. No errors are printed because nothing ran, and unlike the "command not found" case there is not even a stray line to miscount. The real command is `npm run typecheck`, which reaches `../runtime/node_modules/.bin/tsgo`.
- 2026-08-22, the same false green by a second route: `npx tsc` in `plugin/` answers _"this is not the tsc command you are looking for"_ and **exits 0**. Two different commands, two different messages, both a clean-looking type-check that never ran. Whatever the wrapper says, the question is whether the command you ran can produce a non-zero, and the package script (`npm run typecheck`) is the one that can.
- 2026-08-22, vitest run from a subdirectory instead of the repo root: `Tests  no tests`, **exit 0**. A lane grepping for failures sees a pass. Same family as the missing script and the missing exec bit: the command ran, collected nothing, and reported success.
- `bash scripts/lock.sh …` used to verify a moved helper eight different ways: **an explicit interpreter cannot see a missing exec bit**, so the verification could only come out fine.

Three greens-from-a-command-that-never-ran landed in one day in three disguises: a missing script whose error text was counted, a real command over one of three packages described as the whole repo, and a fetch that failed silently with a zero exit. **Name the command and the error count in the report, never "typecheck clean".**

### The filter that can only confirm

- 2026-08-22, `pnpm tsgo | tail -3`: the tail showed a sibling's errors and hid the author's own, so "clean for my files" was reported while the author's file was red on origin. Use a count that cannot hide a match: `pnpm tsgo 2>&1 | grep -cE "error TS"`.
- 2026-08-22, `grep -vE` filtering four noisy files out of a typecheck so the author could see their own: the filtered-out names were reported as still failing an hour after sibling commits had fixed them. **A filter that hides noise also hides the noise going away.**

### The search that manufactures an absence

- 2026-08-22, **a non-recursive glob**. The claim "this literal appears nowhere in the shipped JS" came from `grep dist/*.js`, which does not recurse. The package has 168 JS files and the relevant ones sit under `dist/api/`, so a search that looked at ten files returned a confident clean result, and it was published twice before a second reader re-ran it.
- 2026-08-22, `git log --since=<today's date>` **silently drops the entire day**. A bare current date goes through approxidate and resolves to _now_, so the window is empty. Measured on one file: `--since=2026-08-20` → 8 commits, `--since=2026-08-21` → 7, `--since=2026-08-22` → **0**, `--since='2026-08-22 00:00'` → 7. A tracker sweep using it printed "no commits touched these files since the issue was filed" for six issues, **every one of them filed that day, which is exactly where a same-day fix lives.** Caught only because a known-positive failed to appear: the searcher knew which commit fixed one issue and which file it touched, and the search did not return it.

**Prefer positive evidence to absence, because "appears nowhere" is exactly the claim a bad search manufactures** — when the only available proof is an absence, the instrument is the likeliest thing to be wrong. Make a search say **how much it looked at** before believing a null result, always give a date a time, and **seed any search with a case you know it must return.**

### The wait shorter than the thing waited for

- A fixed sleep shorter than the thing being waited for: the read could only come out empty.
- 2026-08-22, the same in the field: a script read the journal a set interval after the unit reported `active` and found no log line. The line arrived about thirteen seconds after the restart; the read happened five seconds after. **`active` is the unit, not the plugin's boot work.** Trusting it would have produced a defect report about working code. **A fixed sleep is a check that can only come out one way when the thing you are waiting for is slower than your guess** — poll for the line or a timeout, and let the timeout be the failure rather than the silence.

### The assertion that could only pass

- A mocked rejection asserting a mapping: the mapping could only come out correct, because nothing tested whether the rejection is ever produced.
- **Manufactured agreement.** A drill script asserting "card MUST be absent (predicate = silent)", printing PASS on silence. The inference had been withdrawn hours earlier: silence is also what an inert fault looks like, so the check could not fail. Anyone re-running it collects a confident PASS on a retracted claim.
- 2026-08-22, a suite that silently collected fewer tests: run through one path it reported **35 passed, 0 failed**; through the other, **38 passed, 0 failed**. Three assertions had vanished rather than failed, because the case they lived in could not find the script it exercised. Green either way. **The count was the only tell** — which is exactly the rule `test-all.sh` states about itself ("a lane that collected NOTHING shows 0 rather than passing quietly"), failing inside the suite that tests the locking those runs depend on. Record the expected count and compare it, or a shrinking suite reports success forever.

- 2026-08-22, #555 and #569, **idempotent in the common case is the dangerous middle**. The CLI applied a config unset to its own clone and then handed the same path to the write seam, which applied it again. Applying a removal twice to an object KEY is a no-op, so the duplication was invisible — and object keys are almost everything anyone unsets. Against an array INDEX it is not idempotent, because `.0` means "whatever is at position 0 _now_", so a two-element list lost both. **Work that is harmless when repeated survives every test anyone thinks to write**, and only fails on the shape nobody exercised; the unit guard written specifically for the array case passed anyway, because it mocked the writer and asserted on the argument while the second application happened inside the mock. Found by a live run on a two-element array, and only because the checker reported the object half and the array half as TWO results rather than one combined pass. The narrow rule: a seam-side option that operates on the same artefact its caller has already mutated must be idempotent **or** exclusive — and "idempotent for the usual input" is neither.

- 2026-08-22, #569, **one of two restorers checked, and the conclusion happened to hold**. Removing `unsetPaths` from the CLI's write turned on whether anything downstream could reintroduce a removed key. `restoreEnvRefsFromMap` was read and cleared: it iterates `Object.entries` and never adds a key. What was NOT read is that there are **two** restorers — `restoreEnvVarRefs` (`config/env-preserve.ts:89`) runs FIRST, at `io.ts:2351`, and merges against the parsed CURRENT FILE, which is the one place on that path a removed key could plausibly come back. It cannot, for the same reason, so the fix was right — but the evidence offered for it covered half the surface it claimed, and the check read as complete because the function it examined was the one the reasoning had started from. **A conclusion that survives a partial check is not a checked conclusion**; the tell is naming the surface ("nothing downstream re-adds keys") while having read one member of it.

- 2026-08-22, same day, **the board showed holders and not waiters**. Asked whether a queued test run was still armed, the lane checked `lock.sh status` and a `ps` grep, got nothing, and reported "nothing of mine is queued". The status command lists the lock's HOLDER by design; it has no waiter column, so the question "is anything of mine waiting" was answered by an instrument that cannot express a waiter. `pgrep -af lock.sh` showed the process plainly, still blocked on the flock, and it would have taken the lock the moment the gate released and run three suites against files that had since been reverted. **An empty answer from an instrument that has no column for the thing you asked about is not a no** — and the second check (a `ps` grep) failed for an unrelated reason, so two empty results agreed and neither was evidence.

- 2026-08-22, #567, **the correct answer contained the wrong one**. A refusal message had to name the gateway's model-list route, and the test asserted `toContain("/v1/models")`. The correct path is `/proxy/openai/v1/models`, which **contains** that string, so the assertion passed whether the message named the real route or the one that does not exist. The test written specifically to catch that substitution could not detect it. There was no count and no tell here: green in both states, and the matched string was not even wrong, merely shorter than the answer. **Assert the absence** — `not.toContain("GET /v1/models")` — and mutation-check it by putting the old sentence back. The same trap was about to be carried into the live-check line for the roll, which now says to READ the message rather than grep for the path, since a grep succeeds either way. A footnote that sharpens rather than weakens the lesson: the operator later ruled the missing route should exist, so once it was built the message named it again and the absence assertion inverted into a presence one. The assertion was right for the fact of its moment; what has to be maintained is the PAIRING, not either half.

- 2026-08-22, at a round's freeze, **the negative check run against a build that does not carry the fix.** The check asserts an absence — a failed partial does NOT appear in the next request — and the fix was not on the box. **The absence was there for the original reason, and it would have been recorded as the fix working.** Three sibling checks had the same shape. The remedy is not care: a negative check either runs from a script that reads the installed version and refuses, or its line names the commit and the runner confirms it before believing the absence. And the refusal must distinguish **"this build lacks the fix"**, which is a fact about the code, from **"I could not read the build"**, which is a fact about the host — conflating them turns an unreachable box into evidence about the software.

The specific remedies differ — name the script and the file count, invoke it the way the fleet invokes it, poll instead of sleeping, drive the real path — but they are one remedy underneath: **make the check capable of failing, once, deliberately, before you trust its pass.**

---

## Shape 1b: the check that could only fail

Shape 1's mirror, and it costs more. **A check that reads the state before the thing under test can have happened reports a failure that belongs to the check.** Everything above is a green that could never have been red; this is a red that could never have been green, and it does not fail safe. A false pass is caught by the next person who meets the bug. A false failure gets **filed** — and a filed non-bug spends a lane's day, can get working code reverted, and arrives wearing the credibility of a live run.

- 2026-08-22, #537, the live check of "a send that fails offline puts the message back". The probe went offline, clicked send, waited **8 seconds** and screenshotted: composer empty, no attachment, no toast, a new empty chat. **That is indistinguishable from the total loss the issue described**, and it was about to be recorded as the fix not working. The upload had not failed yet — it was sitting at **4%**, because offline uploads do not fail instantly. Watched to resolution instead, it failed at **t+30s** and the product did exactly what it promised: text restored verbatim, attachment tile restored, toast reading "Could not upload the attachment -- the connection dropped. Your message is back in the draft; send it again when you are back online."

- 2026-08-22, the same shape one layer up: **an arrangement step that cannot overlap the event it arranges.** A probe for a drain had to catch callers _during_ a restart, and ran the restart with `execFileSync`. `systemctl restart` blocks until the unit has stopped and started again, so every drain-window caller would have fired **after** the drain, found no drain error, and reported INCONCLUSIVE — through no fault of the product, and indistinguishable from a correct probe on a box where the event genuinely did not happen. Caught by reading the code before the run, not by reading its output, because **its output would have been the same words a correct probe prints.** Fixed by spawning the restart and firing six callers across the window at intervals; the probe now prints every caller's status, so the window is visibly hit rather than asserted.

**Where a probe both causes and observes an event, the causing step must be asynchronous, and the observation must prove it landed inside the window** — print the observations, not just the verdict.

**The tell is available before you file.** Ask what the probe would have shown **if the product were correct** — if the answer is "the same thing", you are looking at the probe. Where the subject is an event, wait on the event and not on a clock: watch until the state you are judging has actually been reached, and let a timeout be the failure rather than the silence.

Its sibling in the same hour, on the same day's other direction: **two checks agreeing on a conclusion is not corroboration when they share a flaw.**

- Asked whether two chats still existed on a box, three checks ran. `session_index.list` at `limit: 400` returned 400 rows and neither key — **out of 5,138**, a conclusion about the whole from under 8%. Raising it to `limit: 2000` returned 500, because the server caps it, so **raising a limit can look like fixing a scan without fixing it**. And a disk grep reported the ids absent — **including one whose transcript had been read an hour earlier**. Two wrong checks and one worthless one, all agreeing with the right answer. Paged properly, 5,138 of 5,138, the answer held: both were genuinely absent, and the third key was found, which is the only reason the two absences meant anything.

**A positive control is what makes an absence speak**, and it is usually free: run the instrument against something you know it must return. An instrument that cannot find what you know is there has told you nothing about what you cannot see.

---

## Shape 1c: four instruments, and none of them the one that matters

Shapes 1 and 1b are one check answering the wrong question. This is _several_ checks answering it, agreeing, and all being right — while the thing a person actually runs was never asked.

- 2026-08-22, #584. One import, `@flowdown-runtime/entry-point-schema.mjs`, resolved four different ways. **vitest** resolved it, because its config had no `@flowdown` alias to shadow the longer one. **`tsc`** resolved it, because `paths` are longest-match. **`vite build`** resolved it once the alias order was fixed, because rollup honours `resolve.alias`. **The dev server did not**, because an alias key shaped like a bare package specifier is treated as a DEPENDENCY by the dev-time `optimizeDeps` scanner, whatever `resolve.alias` says. The operator's dev server was the only thing that failed, and it failed on their machine.

**Every green was true about what it measured, and none of them measured what the operator was running.** They were not four checks of one thing; they were four different questions that happened to share a string.

The trap has a second floor. After the alias order was corrected, **the production build passed while the dev server was still broken** — so a fix proven by `vite build` alone, which is exactly the check a careful person would reach for, would have been reported fixed and shipped broken. The remedy was not a better alias order but removing the ambiguity: a relative path, which has one resolution everywhere.

**Where several tools resolve the same name, they are not redundant coverage.** Ask which one the person who will hit the failure is running, and check that one. And when a fix is for a thing that broke in a specific runner, the proof has to be that runner failing and then not failing — not a neighbouring green.

---

## Shape 2: the adjacent signal, one step to the side

The most expensive measurements of 2026-08-22 were not wrong readings. They were readings of a **neighbouring fact that behaves almost like the one being tested**, right up to the case that matters.

- Arming on a coordinator's subagent session appearing in `active-runs.json` and calling it "the task was claimed". That session exists from job **creation**, so the run was killed before any task existed: `orchestrator: {}`, `tasks 0`, `activities 0`. Nothing had to decide anything, so the absence of the message under test measured nothing at all. The redo armed on `tasks.claimedAt IS NOT NULL` — the task existing, rather than the process that would create one being alive.
- Counting `healing_request_failed` as a successor to `healing_requested`. It **replaces** the request rather than succeeding it, so a failed handover would have read as a pass.
- Reading zero "operator interrupted" lines in a journal as evidence the fix worked, when no job was running to produce one.
- 2026-08-22, two candidate assertions that fail with an **identical message**: which one failed was inferred from the failure line, and the inference was wrong; probing the case settled it. When two assertions share a message, the failure line answers about neither.

The tell is that the proxy is **causally upstream or downstream of the subject rather than identical to it**: a session that exists _because a job was created_ is not a task; a request that _failed_ is not an outcome; an absence with no possible producer is not a silence.

**Ask what else would produce exactly this reading, then arm on the thing itself.** Where the subject is a state, assert the state (`claimedAt IS NOT NULL`), not the process that usually accompanies it.

---

## Shape 3: the empty result, read as a zero and written as content

Most of this document is an empty result **read** as a zero: no tests read as a pass, a 404 with exit 0 read as a clean typecheck, silence read as an all-clear.

On 2026-08-22 the same failure arrived pointing the other way, and caused damage rather than a misreading.

A correction was posted by piping a computed value into `gh issue edit --body-file -`. The transform producing that value **failed on a missing anchor**, so the variable was empty, and the pipeline wrote it: **the issue's body was blanked**, length 0. Restored from an earlier authored copy, with a dated line at the foot saying it had been blanked and restored, so the edit history is not a mystery to the next reader.

**Never pipe a computed value into a destructive writer without asserting it is non-empty first** — `gh issue edit --body-file -`, `> file`, any `--body-file`. The transform failing is the common case; **the writer accepting its silence is what turns that into damage.** One `[ -s ]` or a length check between them is the whole fix.

And when it does happen: restore, and **say in the artefact itself that it was damaged and restored**. A silently repaired record is indistinguishable from one that was always fine, which is the property this whole document exists to avoid relying on.

---

## Shape 4: the record that outlives the decision

A check does not have to be wrong when written. It only has to still be there after the thing it encoded stopped being true.

- **Manufactured disagreement.** A post-roll sampler with `EXPECT_SHA` and `EXPECT_VER` defaulted to values correct when written and stale within a day, while the fleet rolled four times. Run bare, it fails every tenant against a number nobody meant.
- 2026-08-22, **the corpus went stale mid-sweep**: 24 commits landed between two dumps, four of them referencing open issues, and one verdict of "no sign of a fix" was correct when it ran and wrong forty minutes later. On a busy shared tree **a survey has a shelf life measured in minutes and must state the commit it was taken at**, or its negatives read as durable.
- 2026-08-22, log stamps written from a **running estimate of elapsed time** instead of `date -u`: nineteen entries ran up to an hour and forty minutes ahead of a clock that was right. A stamp comes from the clock in the same command that writes the entry.

**Manufactured disagreement is the one people miss, because a failing check feels like a working check.** A stale expectation does not fail safe. **It spends someone's attention instead of saving it**, by sending them to investigate a healthy system. Its mirror, manufactured agreement, is under Shape 1.

The remedies:

- **No pinned expectations with defaults.** `${EXPECT_SHA:?}` beats `${EXPECT_SHA:-<fossil>}`.
- **When an inference is withdrawn, sweep the scripts the same hour.** The lane file gets amended because a human is writing it. The executable does not, unless somebody goes looking.
- **Disarm rather than delete** when the run is part of a record: keep the file, refuse to execute it without an explicit override naming the withdrawal.

---

## Shape 5: the observation stated at the wrong scope

True of what was read, false as written down. Nothing about the sentence looks like an overreach until someone reads the branch you did not.

- 2026-08-22, "these two fields cannot disagree, they come from one ternary" was true of the branch being read and false as a general claim: a second branch bypassed the ternary entirely. **The tell is the scope word:** _cannot_, _never_, _always_. When one appears, name the branches it quantifies over, or say "on this path" and mean it.
- 2026-08-22, **a number that came from a peer's sentence rather than a computation.** "The artefact and the process differ by four hours" was repeated into an argument for caution, where it was the entire basis of the argument, and it was wrong. Computed afterwards, the artefact was 41m43s newer than the running process and had been published for 2m59s. The lane that repeated it named the failure better than the timezone slip it looked like: **a number you did not compute is a claim you did not verify, whoever said it first.** Two quantities were also being conflated, and they answer different questions: artefact-versus-process age says how stale the running code is; time-since-publish says whether a deploy looks staged or interrupted.

- 2026-08-22, **a grouping is a claim, and it does not read like one.** A checklist gained a category for checks reachable only by breaking the box first, and three issues were listed under it — taken from a colleague's message that had named the three together. One of them did not belong: its own entry, four sections above in the same file, said "dev tooling, dev-host is enough" and was right, because the fault injector arms per entity with a TTL and clears. **Three items listed together assert that they share a property**, and that assertion is exactly as unverified as any other borrowed sentence — but a list reads as an _arrangement_ rather than as a claim, so it slips past the scrutiny a sentence would get. The tell in this instance was structural: the category was being written **from a message rather than from the document**, and the document disagreed on a page the author had already written.

**Why a relay is worse than an unchecked claim of your own: a claim gets no stronger by being passed along, and it does get more confident.** An unverified thing you worked out yourself still feels provisional, and you hedge it. The same thing arriving from a colleague feels settled, and you state it. Nothing was added between those two moments except a person.

2026-08-22, the case, recorded because it is ours and because of how it ended. A coordinator relayed to a lane that a blocking fixture had been solved; the lane relayed it back into a document going to the operator. **Neither had opened the file.** Both had, that same hour, written rules against exactly this — one of them into this document. It was caught only because the lane happened to be editing that line for another reason and checked the commit on the way past. **Had it been a line nobody was touching, it would have reached the operator with two people behind it and neither having looked.** The claim was true, as it happens. That is not the point: it was true by luck, and it was confident by relay.

### A false reason for a true conclusion

2026-08-22, the declaration versus the shipped code. The claim was settled by going to the dependency's **shipped JavaScript** rather than its `.d.ts`, which was the right instinct: a type declaration is a claim about the code, and the code is the code. But the sentence produced was _"the literal appears nowhere in the shipped JS"_, and a second reader grepped it and found it **twice** — as INPUT case labels in switches mapping a provider's wire value onto the runtime's own vocabulary (`case "tool_calls": return { stopReason: "toolUse" }`). The conclusion held and the evidence got **stronger**: the string is not absent, it is _handled and deliberately translated away_ before it could reach the field in question. Absence shows a string is unused; a mapping shows it is converted.

The lesson is about what a durable record costs: **a false reason for a true conclusion is what sends the next reader to re-verify, find the counter-example, and reopen a settled question.** Re-checking a colleague's grep is warranted precisely when the sentence is about to become the reason nobody looks again.

### And check which direction a hazard runs

Writing durable state persists and can mask a later run. Deleting a cache row heals. The two look identical from outside: "a restore broader than the arrangement" sounds like the drill-poisoning shape and is its mirror. A drill that writes a durable `routing_unavailable` row poisons every later drill in the loop. A restore that deletes one is benign, because the router retries a flagged model as a last resort rather than let a stale row deny the run a model, and `not_in_catalog` is re-flagged at the next compile by the mechanism that wrote it.

Check which direction a hazard runs before reporting it. That claim was withdrawn by its own author on re-reading the store, after being escalated a level by a coordinator who repeated it without reading the code.

---

## Building instruments that cannot lie

The constructive half. These are the patterns that survived the sweep of 43 instruments from the round.

### Arrange the state you assert on

**A script that arranges the state it asserts on cannot be invalidated by the world moving underneath it.**

Every instrument that survived shares that property. One flips a provider off itself, tests, restores, and verifies the restore by **re-reading the store** rather than trusting an `ok: true`. Another sets the model flag it depends on instead of assuming a pre-existing one. A script that assumes a fixture is only as good as the day it was written.

### Build the fixture so a null result cannot look like a positive one

2026-08-22, from a measurement that had already failed three times that day. The claim under test was that a sweep now distinguishes "transcript absent" from "transcript unreadable", where the old code reported both identically. A fixture of unreadable rows alone cannot separate "the fix works, so they were left alone" from "the cursor never reached them", and those two produce the same log: nothing.

The fixture that settled it planted, in the same batch, **one row whose transcript was absent alongside the unreadable ones.** The absent row's drop line proves the pass arrived; the unreadable rows' warning proves what it decided when it got there. One pass, one millisecond apart, both verdicts in the same log line pair, repeated ten passes later so it is a replication rather than an observation.

Carry the same three controls with it: the environment's own counters unchanged (restart count, main pid), the confounding traffic absent (no reads that would trigger the work by another route), and **the fixture itself verified still present at the end** — an unreadable directory can evaporate into exactly the absence it was built to be distinguished from, and then the null result looks like a pass.

### The mutation harness needs its own controls

A mutation run's output has two failure modes that look identical from the outside: **the mutation was killed** (good) and **the harness never ran** (worthless). Three times in one afternoon, on 2026-08-22, a mutation pass reported `no tests` with **exit 0**: a python edit that broke the source so nothing collected; a nested `bash -c` with a heredoc inside that mangled its own quoting so every line said `no tests`; and a persisted shell cwd that put the lock helper out of reach, giving "No such file or directory" and exit 0. All three would have been recorded as results by anyone reading the exit code.

**A mutation run must print its baseline and its restore, and both must show the expected count.** Those two lines are the only thing that separates a killed mutant from a harness that never started — a restore that finds no tests is impossible if anything was ever working, which is what gave the second case away.

Two practical corollaries: write the mutation script to a **file** rather than nesting it in `bash -c`, because nested quoting with heredocs inside a locked wrapper is not worth debugging twice; and never read the exit code alone, because every one of these was 0.

And: **mutate, never register.** Prove a test bites by reverting the code under it, not by re-running it.

### When the subject is that something did NOT happen, count the calls

2026-08-22, the preemptive form, from a lane applying the day's lesson before it bit: a test that a pair "already recorded as baselined never reaches the probe" asserts by **counting the calls the probe would have made**, not by checking the outcome. Without the count, "the short-circuit worked" and "the probe never ran at all" produce identical results, which is precisely how two mutations passed earlier the same day. When a test's subject is that something did NOT happen, assert on the mechanism, not on the result.

---

## What to do instead

- **Name the invocation, not the result.** "Tests pass" and "`vitest run src/test/` passes" differ by eighteen files, invisibly.
- **Run the command the gate runs.** `tsc -p` and `tsc -b` are not synonyms.
- **Ask what else would produce exactly this observation.** If a broken system would print the same thing, it is not a check.
- **Make a null result say how much it looked at.** A count of files, commits or rows examined turns an absence into evidence.
- **Prefer a check one layer out from the change**, and beneath both halves when two fixes overlap. See [a fix verified through the layer you changed](../problems/verified-through-the-layer-you-changed.md).
- **No pinned expectations with defaults.** `${EXPECT_SHA:?}` beats `${EXPECT_SHA:-<fossil>}`.
- **When an inference is withdrawn, sweep the scripts the same hour.**
- **Disarm rather than delete** when the run is part of a record.
- **Mutate, never register.**
- **Seed a search with a case you know it must return** before believing what it does not return.
- **Before filing a defect from a probe, ask what the probe would show if the product were correct.** Same answer means the probe is the finding.
- **Two checks agreeing is not corroboration when they share a flaw.** Count what each one actually covered before letting them agree.
- **Assert non-empty before any destructive write.**
- **Read the consumer, not the type.** A declaration states a shape and says nothing about who reads it; the function that resolves it names the property and its scope together.
- **Check the claim you are about to repeat**, including one from a colleague and especially one you agree with. Relaying adds confidence and no evidence.
- **Ask whether the state can be manufactured off to one side** before concluding a check needs a venue, a quiet box, or breakage.
- **Leave something concrete for the next reader to check** — a count, an invocation, a range, a commit. That reader is often you tomorrow, and by then you are a different reader.

## Instances from the 2026-08-22 evening, by shape

Added as a block because they arrived in one evening and each is one paragraph, not because they belong together otherwise. Call-signs kept: whose instrument it was matters when someone re-reads it.

**A sub-lane truncation, 1 of 15** ({26d} reading a sweep). The same shape as the `head -20` enumeration above, one level down: a summary counted one lane and read as the set. **The enumeration family does not need a list to bite — it needs any output whose completeness is not stated.**

**A consequence read as a cause** ({563}). A downstream symptom was reported as the defect, and work was spent on the symptom. Its sibling is worth keeping with it: **claiming a fault you did not cause is the same defect as denying one you did.** Both put a wrong name on the record, and a wrong attribution costs whoever reads it next, whichever direction it runs.

**The gate measures the tree, not the commit graph** ({e9c}, {90d}). A green gate says the working tree passed at that moment. It does not say the commits in it are the commits you think, or that nothing landed between the run and the read. **A pass is evidence about a filesystem, and a sha is evidence about history; do not spend one as the other.**

**A record that is true and reads as though it claims more** ({b8e}). A flow run recorded `completed` having done nothing, found only by comparing a nonce; and the #467 marker named version `"0.0.0"`, which is a real value that reads as a real build. Neither record is false. **Both are true statements that a reader completes incorrectly**, which is a different defect from a lie and is harder to find, because there is nothing wrong to notice.

**Arranging the state the wrong way gives a clean false negative** ({26d}, #568). The instruction was to kill a coordinator to observe a recovery notice. Killing it would have registered an operator interrupt, which makes that branch defer and return **by design** — so the arrangement would have produced no notice, and the absence would have read as the fix not working. **Before arranging a state, check that the arranging does not engage a gate that suppresses the thing you came to see.**

**The delegation trap: 83 characters of thinking read as output** ({b8e}, the #509 arm). A subagent's reasoning trace was taken for its result. **A delegated answer needs its shape checked before its content is believed** — length alone would have caught this one.

**And the summary line for the evening** ({f1d}): the two near-misses were **instruments, not code**. Nothing shipped broken because a fix was wrong; twice, something nearly shipped because a measurement was.

## Related

- [Made stale by a neighbour's change](../problems/stale-by-a-neighbours-change.md) -- the version with no diff to point at.
- [A fix verified only through the layer you changed](../problems/verified-through-the-layer-you-changed.md).
- an internal note -- what a drill can and cannot prove.
- an internal note -- the gate built to be honest by construction.
