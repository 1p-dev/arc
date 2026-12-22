# A Linux Sidekick node is refused in Linux words, and where the runtime says them

2026-11-12, from the Sidekick Linux acceptance run (`linux-v0.1.0-rc.2`). The desktop app has a connection page with a picker and ticks; a Linux node is a service with no screen, where access is `sudo sidekick access <off|observe|change|full>` and folders are `[[folder]]` entries in `/etc/sidekick/access.toml`. The Sidekick service's own gate already says this, but the Player One runtime says some refusals first, from the node's caps and the refusal code, in the desktop's words. Commits `220aa96492` and the follow-up.

## Where the runtime words a refusal itself, and what it does on Linux

- All the Linux sentences are in `runtime/src/infra/sidekick-linux-wording.ts`, chosen by the node's declared platform (`isSidekickLinuxPlatform`: the connect frame's `linux`, trimmed and lower-cased). Only the sentence changes; codes and details are the contract's. Windows, macOS and a node that declares nothing keep the desktop text word for word.
- The shell pre-check, `sidekickModeRefusalMessage` (called from `executeNodeShellCommand`): `... shell commands need Change things or Full access. Ask whoever administers this computer to run "sudo sidekick access change"; "sidekick status" shows where access stands`, the same as the service's.
- `sidekickFilesFailureText` (`nodes-files.ts`): `SIDEKICK_FS_OUTSIDE_ROOTS` and `SIDEKICK_FS_READ_ONLY` name the `[[folder]]` entry and `/etc/sidekick/access.toml`, built from the code, not from the node's text.
- `sidekickScreenFailureText` (`nodes-screen-capture.ts`), the generic reading every family falls through to: `SIDEKICK_MODE_REFUSED` names the choice for the mode the verb needs (mapped from the label through `SIDEKICK_LINUX_ACCESS_CHOICE`); `SIDEKICK_TOOL_NOT_GRANTED` says shell and files come with `change`, and that no choice gives a service a screen. The thrown-error path never carries `details.tool`, so there it falls to a generic sentence naming `change` and `full`.
- The exec picker's "no attached node can run commands" (`bash-tools.exec-node-select.ts`): `sidekickRunCommandsRequirement` takes the paired nodes' platforms. All Linux says the sudo command; no Linux node keeps the tick sentence exactly; a Linux node beside any other (or one with no platform) says both.
- The nodes tool's description is shared across platforms, so it says `(the connection page on a desktop, /etc/sidekick/access.toml on Linux)`.
- The platform reaches the readers as a trailing optional argument on `sidekickFilesPayloadFailure`, `sidekickFilesMessageFailure`, `sidekickPayloadFailure`, `sidekickMessageFailure` and the two control readers, from `SidekickComputer.platform` in `nodes-tool.ts`. A new reader of a refusal code needs it too, or a Linux node gets the desktop's words from it.

## The rule that held every sentence

- A refusal's text must never contain a phrase older runtimes read as transient (`tool-error-context.ts`: rate limit, overloaded, timed out, timeout, temporarily, try again, econnreset, socket hang up, connection reset/closed/refused/aborted), or they retry it. `sidekick-linux-wording.test.ts` walks every Linux sentence (every mode, tool, and platform mix) against that list and against `classifyToolError`, and against the desktop's own words (ticked, tick, connection page, picker, Run commands), with the mixed-fleet requirement as the one sentence allowed to name both.
- "do not retry" is fine; it is "try again" that matches.

## Not changed

- The desktop wording, anywhere. A Linux node's own refusal text, when a call reaches it, is the service's and is shown as it arrives.
- The standing line and the mode-change entry were not checked for desktop words on a Linux node.

## Curation follow-up

Obvious related files: an internal note. A focused capture during active work, not a complete memory reconciliation.
