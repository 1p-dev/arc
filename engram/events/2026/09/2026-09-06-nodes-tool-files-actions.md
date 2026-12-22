# Sidekick: the gateway side of the Files tool (2026-09-06)

The Player One half of "Files wire contract" in an internal plan, built by a lane agent while the companion half is built to the same paragraph in the Sidekick repository. Branch `lane/sidekick-files-actions`, nothing merged or deployed; the operator reviews and commits.

## What an agent can now do

On a computer in Advanced access with Files ticked (or in Full access), four `nodes` actions work inside the folders the person granted on the connection page: `fs_list`, `fs_stat`, `fs_read` and `fs_write`. The standing per-computer line names the grants, so the agent knows what it may reach before it plans anything:

```
[Sidekick on dev-pc: Advanced access: screen, act, files (Documents rw, Projects r)]
```

## What changed

- `runtime/src/infra/sidekick-contract.ts`: `advanced` is a fifth mode and a fourth verb list (`fs.list`, `fs.stat`, `fs.read`, `fs.write`), which Full access inherits the way every mode inherits the ones below it. New capability vocabulary: `sidekick.files:<r|rw>:<folder name>` for the grants, `sidekick.tool:<screen|act|shell|files>` for the ticks of the checklist mode, `SIDEKICK_TOOLS` and `SIDEKICK_FILE_ACCESS`. Gate 3 (the per-platform command allowlist) needed no edit at all: `node-command-policy.ts` spreads `SIDEKICK_VERBS`, so the four verbs were allowlisted on every desktop and on no phone the moment the contract listed them, which is what that file was centralised for.
- `runtime/src/infra/sidekick-mode.ts`: `readSidekickFileGrantsFromCaps`, `sidekickFileGrantList` and `readSidekickToolsFromCaps` -- the reading of the new vocabulary, next to the reading of the mode. `Advanced access` joins `MODE_LABELS`, which is a compile error until it does.
- `runtime/src/infra/sidekick-node-prompt.ts`: the standing line. In Advanced access the ticked tools are the label and the grants ride on the `files` entry; in a preset mode the grants are a clause of their own after it. Ticks render in contract order, so a companion that reorders its caps cannot rewrite every live session's cached prompt prefix. Past eight folders the rest are counted (`and 3 more`) rather than grown into the prefix.
- `runtime/src/agents/tools/nodes-files.ts` (new), with `nodes-files.test.ts`: payload parsing, the listing table, the params builders and the refusal wording, on the split `nodes-screen-capture.ts` holds for Observe and `nodes-control.ts` for Control. Two hook lines plus the four cases in `nodes-tool.ts`, and `nodes-tool.files.test.ts` proves the wiring against the real module.

## Decisions worth keeping

**A mode too low and a box not ticked are two refusals, not one.** The first draft of this work read a `SIDEKICK_MODE_REFUSED` from a computer already in Advanced access as an unticked Files box, because the plan had one code and no way to tell them apart. The operator settled it in the plan on 2026-09-07 instead: an unticked tool is `SIDEKICK_TOOL_NOT_GRANTED`, naming the tool in `details.tool`. That reading lives in `sidekickScreenFailureText` in `nodes-screen-capture.ts`, not in the Files module, because every family meets it -- in Advanced access the person ticks `screen`, `act`, `shell` and `files` one at a time, so a screenshot, a click and a file read are each refused by an unticked box and all three want the same sentence. The sentence names the box as the connection page labels it (`Act on the screen`, not `act`), through a new `sidekickToolLabel` beside `sidekickModeLabel`; a tool name this gateway does not know is passed through rather than guessed at, since a newer companion may tick something that did not exist here.

**The facts a refusal has to name come from `details`, never from the prose.** `details.root` for `SIDEKICK_FS_READ_ONLY`, `details.roots` for `SIDEKICK_FS_OUTSIDE_ROOTS`, `details.tool` for `SIDEKICK_TOOL_NOT_GRANTED`, with `message` as prose only (plan, 2026-09-07). Reading a root out of the message is how a refusal ends up saying `Projects is read-only is read-only`. `details.roots` takes an array or one string, because either is a reasonable thing to send. For the roots there is a second source: the gateway already holds the grants in the caps, so the order is `details.roots`, then the caps-derived list (`Documents rw, Projects r`), then the message, then `none advertised` -- which is itself the answer, since a computer with no grant refuses every path.

**A read splits at 20,000 characters, and binary never crosses into the transcript.** Short text comes back inline. Anything longer, and anything base64, is written to the managed temp dir and reported as `MEDIA:<path>` the way a screen capture is, with the head still shown and an exec-style marker naming both losses separately: what the gateway did not show (the whole of it is in the file) and what the computer never sent (`so read on with offset=812340`, bare, because it is a value to paste into the next call). A short read the computer capped keeps its text inline and gains only the marker: writing five lines to a file the model then has to open would be a round trip to say what is already in front of it.

**A relative path is refused before the call leaves.** A companion has no working directory the way a shell session does, so `Documents/march.pdf` cannot mean anything to it. The tool refuses absolute-or-`~` locally rather than spending a round trip on somebody's machine to be told the same.

## What the gateway side sent back to the contract

Five things the wire contract did not settle, raised from here and written into the plan on 2026-09-07 (`docs(planning): files contract clarifications from the gateway side`): the unticked-tool code above; `details.root` / `details.roots` rather than prose; `fs.read`'s `offset` and `size` are bytes while `content` is text, so a resumed read uses the byte count returned and never the character count shown, which differ on any non-ASCII file; `fs.list` returns folders first then names in order, because directory enumeration order is not stable between two calls and a shuffled table reads as a folder that changed; and `fs.write`'s `encoding` defaults to `utf8`, which the tool sends explicitly anyway rather than letting it be guessed.
