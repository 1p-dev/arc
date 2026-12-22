# Two defects macOS lane 4 found: an over-budget run's "empty" retained output, and the standing line's missing shell

Date: 2026-09-10. Both were reported from the Sidekick repository's Mac lane-4 access-picker/full-access/files record; both turned out to be older and wider than the Mac.

## Defect 1: the retained output was never empty, the paging coordinate was in the wrong unit

Lane 4 ran `seq 1 20000 | sed s/^/probe-line-/` on a paired Mac in Full access, got the truncation marker, asked `process log` with the offset it computed from the marker, and read `(no output recorded)`.

`process log`'s `offset` and `limit` count **lines** (`sliceLogLines` in `runtime/src/agents/bash-tools.shared.ts` splits the retained text and slices by line index). Every number the node truncation marker printed was a **character** count, and the marker's advice was the bare phrase "offset/limit reads the rest", so the model had two units in one sentence and no label on either. It reconciled them the only way it could, by passing the character count, landed 300,000 lines past the end of a 20,000-line log, and got an empty slice. The empty slice printed the same `(no output recorded)` a run that produced nothing prints, so an intact retained log was indistinguishable from a lost one and was reported as a retention defect.

The registry had held the whole run the entire time. The test that proves it is the plainest one: `process log offset=19999` on that same session answers `probe-line-20000`.

The `sidekick-use` skill taught the wrong unit too, in its worked example: `process { action: "log", sessionId: "brisk-harbor", offset: 20000, limit: 20000 }`, where the 20,000 was the character budget the sentence above it had just quoted. So the model was not guessing; it was following the skill.

**The three limits are untouched and still three.** The wire clamp, the shown budget and the retention budget in `runtime/src/agents/bash-tools.exec-node-output.ts` all behave exactly as they did, and the marker still names which of them cut the stream. Nothing about retention changed.

What changed, all of it about saying which unit a number is in:

- `runtime/src/agents/bash-tools.exec-node-shell-result.ts`: the marker names the offset outright rather than leaving the model to derive it. `process log sessionId=ab12cd34 offset=1247 reads the rest (offset and limit count lines, not chars), retained for 30 min`. The offset counts only the lines the result showed **whole**, so a result cut mid-line pages that line again in full rather than resuming inside it and dropping the half nobody saw. stderr's marker counts the whole of stdout first, because the registry keeps one aggregated string per run with stdout appended before stderr, so a stderr offset starting at zero would page a line stdout already showed.
- `runtime/src/agents/bash-tools.process.ts`: an empty slice from a log that is **not** empty now says so, naming the offset asked for, the line count and the character count, and repeating that the unit is lines. `(no output recorded)` is kept for a session that genuinely recorded nothing. The `offset` and `limit` schema descriptions were "Log offset" and "Log length"; they now say LINES, which is the root cause in one word and helps every caller, local commands included.
- `runtime/assets/skill-data/sidekick-use/SKILL.md`: the worked example pages from the offset the marker names and says the unit.

The general rule worth keeping, which is the same shape as the `maxOutput` defect this file's neighbour of 2026-09-06 records: **a number a tool tells the model to hand back must be in the unit that tool takes.** Printing a size in one unit and a coordinate in another, in one sentence, is not a hint, it is a trap; and an out-of-range answer that reads identically to an empty one turns the trap into a bug report against the wrong subsystem.

Tests: `runtime/src/agents/bash-tools.exec-host-node-shell.test.ts` gains a "paging an over-budget run through the process tool" block that runs the real 20,000-line output through the exec path and pages it back out of the real registry through the real `process` tool: a run over the shown budget but under the wire clamp, the last line still readable at offset 19,999, a deliberately character-shaped offset answering with the explanation rather than `(no output recorded)`, a run over both limits carrying both clauses, and stderr paged from past the whole of stdout. `runtime/src/agents/bash-tools.exec-node-shell-result.test.ts` gains the two unit cases the arithmetic turns on: resuming at a line the result stopped inside, and stderr's base offset.

## Defect 2: no companion had ever advertised its shell, on any platform

The standing line on the Mac read `[Sidekick on <computer>: Full access]` where an internal plan promises `[Sidekick on <computer>: Full access, PowerShell 7]`.

The gateway was never at fault and neither was the Mac. `runtime/src/infra/sidekick-node-prompt.ts` has read a `sidekick.shell:<name>` capability and rendered it as the line's last clause since the line was built, and `platform-tests/unit/prompt-builder-bytes.test.ts` proved it with a hand-written `sidekick.shell:PowerShell 7` fixture. Nothing in the Sidekick companion had ever produced that capability: its client config builder emitted `vault.substitute`, the mode and tool caps, and the folder grants, and stopped. So the clause was missing on Windows exactly as much as on the Mac, and the plan's Windows example was aspirational. It was found on the Mac because the Mac was the first place anybody held the rendered line against the plan.

The classic shape: a fixture on one side of a wire, and nothing on the other side that ever produces it. The gateway's test passes forever.

The fix is on the companion, because only the companion knows its shell, and it has to be known at connect: the point of the standing line is that the agent knows which syntax it is writing before it writes any, which is too early to learn it from a run result.

- Sidekick's shell discovery gains the `sidekick.shell:` prefix helper (`advertised_shell` / `shell_cap`), keeping the prefix beside shell discovery for the same reason `sidekick.files:` lives with the filesystem grants.
- The name advertised is the product's, not the executable's: `PowerShell 7`, `Windows PowerShell`, or the unix shell's own name. `pwsh` tells a person nothing and tells a model less.
- A candidate is advertised only when its program is actually on the machine. `discover()` puts `pwsh` first on Windows whether or not PowerShell 7 was ever installed, and the fallback to 5.1 happens by spawning, which is far too late to put in a capability. `program_exists` does the `PATH` lookup a spawn would, `PATHEXT` included on Windows. The executable bit is deliberately not checked on unix: this decides what to advertise, not what may run.
- No version is attached to a unix shell. At connect no session has run and nothing has asked one for its version; a guessed number in a line whose whole purpose is that the agent can trust it without asking would be worse than no clause at all. `ShellInfo.version` in a run result is where a real version belongs.
- Sidekick's capability provider extends the advertised caps with the discovered shell capability.

A mode change does not lose the clause: the gateway's `sidekick.mode.changed` handler rewrites the live caps through `withSidekickModeCap`, which replaces the mode token and keeps every other capability.

Contract: `SIDEKICK_SHELL_CAP_PREFIX` moved into `runtime/src/infra/sidekick-contract.ts`, where both sides' agreement lives, and `sidekick-node-prompt.ts` now imports it rather than declaring it; the matching constant and contract assertion landed in the companion side in the same batch.

**`oc_nodes devices` carrying no shell field is not a defect.** Lane 4 reported it alongside the line, but the ruling of 2026-09-07 (recorded in an internal plan) keeps the shell out of the listing on purpose: which shell a command lands in says nothing about what the connection grants, and `devices` reports the grants. `runtime/src/agents/tools/nodes-tool.devices.test.ts` already pinned it, and now pins both halves together with the Mac and the PC side by side, so the next person to read lane 4's note finds the answer instead of re-opening it.

Tests: unit and contract tests on the companion side, the two-surface case in `nodes-tool.devices.test.ts`, and a Mac line in `platform-tests/unit/prompt-builder-bytes.test.ts` beside the existing Windows one.

## The live proof still owed

Neither defect was proved live from this lane: a computer cannot be paired from here. Both recipes want a paired computer and, for the second, a companion rebuilt from this working tree, since an installed v0.1.0 sends no shell capability at all.

Output paging, on a paired computer in Full access or in Change things with Run commands ticked:

1. `exec { host: "node", command: "seq 1 20000 | sed s/^/probe-line-/" }` on a Mac, or `1..20000 | ForEach-Object { "probe-line-$_" }` on Windows.
2. The result's marker must read `process log sessionId=<id> offset=<N> reads the rest (offset and limit count lines, not chars), retained for 30 min`, with `<N>` a line number in the low thousands, not the character count beside it.
3. `process { action: "log", sessionId: "<id>", offset: <N>, limit: 20 }` returns `probe-line-<N+1>` onwards. This is the exact step that answered `(no output recorded)` on 2026-09-10.
4. `process { action: "log", sessionId: "<id>", offset: 19999 }` returns `probe-line-20000`, which is the whole run proved pageable end to end.
5. Deliberately pass a character-shaped offset, `offset: 320000`. It must answer `(nothing at offset 320000: this log has 20000 lines and 320000 chars, and offset and limit count lines, not chars)`, never `(no output recorded)`.
6. After 30 minutes the same id must answer that its output is no longer retained, which is the tombstone and a different sentence again.

The shell clause, with a companion built from this tree:

1. Connect it and read the standing line from a chat. On the Mac it must read `[Sidekick on <computer>: Full access, zsh]`; on a Windows machine with PowerShell 7 installed, `PowerShell 7`, and on one with only 5.1, `Windows PowerShell`.
2. `oc_nodes devices` for the same computer must still carry no shell field. That is the 2026-09-07 ruling holding, not a regression.
3. Change the access on the connection page and read the line again: the shell clause must survive the mode change.
4. The Windows half is the one genuinely unproven, since neither this lane nor lane 4 has a Windows box: a machine without PowerShell 7 is the only place `program_exists` earns its keep.

## What the plan should record

1. an internal plan, "Where it stands": the `(no output recorded)` paging failure is fixed, and it was never a retention defect. Say so, because the note as written sends the next reader to the retention path.
2. an internal plan, gateway item 4: the truncation marker's example still reads `process log sessionId=... offset/limit reads the rest`. It should carry the named offset and the unit, since that example is what the skill and the implementation were both written against.
3. an internal plan and FULL-ACCESS.md both show the shell clause as though it worked. It did not, on any platform, until now; and the spelling is the product's name, so a Mac reads `zsh` and a Windows machine reads `PowerShell 7` or `Windows PowerShell`.
4. Lane 4's item 5 ("the standing line on macOS carries no shell name") should be recorded as having been platform-wide, and its `oc_nodes devices` half closed as working as ruled on 2026-09-07 rather than left open.
5. The companion must be rebuilt and reinstalled before the clause appears: an installed Sidekick v0.1.0 advertises no shell.
