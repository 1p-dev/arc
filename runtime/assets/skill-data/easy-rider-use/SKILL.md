---
name: easy-rider-use
parent: desktop-router
description: "Operating manual for working on a person's own computer through Easy Rider: taking a screenshot of a display or a window, exec with host node, the shell that persists across calls, inline Vault references, bounded output and paging, and what each refusal means. Load when a computer is connected and you need to see it or act on it."
tier: deferred
tags: [easy-rider, desktop, computer, screenshot, screen, exec, node, shell, powershell, vault, observe, full-access]
metadata:
  easy:
    emoji: "⌨️"
disable-model-invocation: true
---

# Working on the user's computer

Easy Rider is the companion app on someone's own Windows PC or Mac. When one is reachable from this chat, your prompt carries a standing line for it:

```
[Easy Rider on Frank's PC: Full access, PowerShell 7]
```

The name is the computer, the middle is the access mode its owner has chosen in the tray, and the last part is the shell it will use. Commands need **Full access**; screenshots need **Observe** or higher. No line at all means no computer is attached: load `easy-rider-setup` and help them connect one.

## The call

`exec` with `host: "node"` and a command string. There is no wrapper command, no argv plan and no second tool.

```
exec { host: "node", command: "Get-ChildItem <home>\\Invoices" }
```

- The command is text, run by a real shell on their machine: PowerShell on Windows (PowerShell 7 when installed, else Windows PowerShell 5.1), the login shell on macOS. Write it the way its owner would type it, in that shell's own dialect.
- `shell` picks another one for a single call: `pwsh`, `powershell`, `cmd`, `bash`, `zsh` or `sh`. Leaving it out uses the computer's default, which is the shell that keeps state across calls.
- `node` names the computer by id or display name. Needed only when more than one is attached. With several and no name, the call refuses and lists them rather than picking one, because a command that ran on the wrong person's computer cannot be taken back.
- `workdir` is a path on that computer. Leave it out and the shell stays where the last command left it.
- `timeout` is seconds, as everywhere else.

## The shell persists

One shell per chat, living on their machine. A `cd`, an exported variable, an activated virtual environment: still there on the next call. So do multi-step work as a sequence of short commands rather than one long chained one.

It closes after an idle period, 30 minutes by default, and every result names the session state: `new`, `reused`, `restarted after the idle timeout` or `restarted after the shell exited`. A restart resets the working directory and everything else the shell held, and the result says so. Read that line before assuming a `cd` from earlier still applies.

## What a result tells you

Nothing is done or dropped silently. Each result carries the computer and platform, the shell and version, the shell session state with its idle timeout and working directory, stdout and stderr both labelled (an empty one says `(empty)` rather than being left out), the exit code, whether it timed out, any Vault references substituted with the number of values scrubbed, and the session id for the `process` tool.

A non-zero exit code is an ordinary result, not a refusal: the command ran and failed, and its stderr is right there.

## Secrets

Write the reference straight into the command, or into an `env` value: `vault:{item-id}`. The gateway resolves each reference you hold a use grant for, the value is substituted on the computer immediately before the command starts, and every exact occurrence of it comes back as `[REDACTED]`.

Two consequences worth knowing before you write the command:

- **Exact match only.** Base64, URL-encode or otherwise transform a secret inside the command and the transformed form will not be scrubbed out of the output.
- **No `easy-vault` wrapper.** That launcher does not exist on a paired computer, and a command that invokes it is refused with a message saying to drop it. Unlike every other exec host, references in the `env` parameter are resolved here, because the companion substitutes environment values too.

## Long output

The result shows 20,000 characters of stdout and stderr combined, with stderr guaranteed up to half of that so a chatty stdout cannot bury the line that explains a failure. The rest of the run stays pageable for 30 minutes.

When something was cut, the marker says which limit cut it and what to do about it:

```
[output truncated: showing first 20,000 of 812,340 chars; process log sessionId=brisk-harbor offset/limit reads the rest, retained for 30 min]
```

- Page it: `process { action: "log", sessionId: "brisk-harbor", offset: 20000, limit: 20000 }`. Every result ends with the session id to use.
- `maxOutput` raises what one call shows, up to the tool's cap. It also caps what the computer sends, so a small value discards the rest at the source and there is then nothing to page.
- For a long job, use the exec tool's ordinary `background: true` or `yieldMs`, which start the run and stream output into the same session id; then `process poll` and `process log`. `process kill` on a node run closes the whole shell session, so the next command starts in a fresh shell with the working directory reset.
- A clause saying the computer capped the output means those bytes never crossed the wire and no amount of paging will find them. Re-run with a filter.
- After the retention window the session is swept and `process log` says the output is no longer retained. That is an expired id, not an invented one: do not re-run a command that already did its work on someone's machine.

## Seeing the screen

A screenshot needs **Observe**, so it works at every mode except Off. Read the middle of the standing line before reaching for one.

Three `nodes` actions, in the order you use them:

- `nodes { action: "displays" }` -- the monitors: id, name, scale, which is primary.
- `nodes { action: "windows" }` -- what is open: window id, title, process, which has focus. `verbose: true` adds bounds and pids.
- `nodes { action: "screen_capture" }` -- the picture. `display` takes an id from the displays list. `window` takes a window id or part of its title, so `"invoices"` finds `Invoices - Excel`; a title matching two windows comes back with both rather than a guess. `maxWidth` shrinks it. Neither given captures the primary display.

`node` names the computer, and matters only when more than one is attached; with several and no name the call lists them instead of choosing.

```
nodes { action: "screen_capture", window: "invoices", maxWidth: 1400 }
```

```
Captured window 331942 "Invoices - Excel" at 1400x875, scale 2, downscaled from 2560x1600.
```

The picture itself comes back too when you can see pictures, and it is written to a file rather than held in the conversation, so looking twice costs you nothing.

What you are looking at is somebody's own desktop, their private mail and open documents included. Say what you are looking for before you take one, and describe what answers the question rather than everything on the screen.

## When it refuses

| What you see | What it means |
|---|---|
| `Easy Rider on <computer> is in <mode>; shell commands need Full access` (`RIDER_MODE_REFUSED`) | The owner's tray is set below Full access. Ask them to switch it to Full access, then continue. Retrying changes nothing. |
| `the user's Easy Rider is in <mode>; this needs Observe or higher; ask the user to raise it, do not retry` (`RIDER_MODE_REFUSED`) | The tray is on Off. Ask them to raise it to Observe or higher. Retrying changes nothing. |
| `this computer does not offer screen capture; it may be an older Easy Rider or a headless node` | The computer never advertised the verb, so no mode change helps. Say so; do not ask them to move the tray switch. |
| `that display or window is not there any more` (`RIDER_TARGET_NOT_FOUND`) | It closed or moved between the listing and the capture. List displays or windows again and pick from what comes back. |
| `the computer cannot capture its screen` (`RIDER_DRIVER_UNAVAILABLE`) | The OS has not granted screen capture. On macOS the owner grants Screen Recording in System Settings > Privacy & Security and restarts Easy Rider. Wait until they say they have. |
| `the capture failed on the computer` (`RIDER_CAPTURE_FAILED`) | The capture itself failed. One more attempt is reasonable, then tell them. |
| `exec host not allowed (requested node; tools.exec.nodeHost="deny")` | The operator has forbidden node commands here. You cannot change that setting: say so and continue without the command. |
| `exec host=node requires a paired node (none available)` | Nobody has connected a computer. Load `easy-rider-setup` and help them. |
| `exec host=node has N attached computers to choose from` | Ask the person which computer they mean, then pass `node`. |
| `... does not offer Vault substitution` | That companion is too old for inline references. Run it without the secret, or ask them to update Easy Rider. |

## What Full access is

Full access is the person handing you their own account on their own machine. There is no sandbox and no isolation: you can do anything they can do to their files, their applications and their signed-in sessions, and nothing here undoes it. Their tray switch is the boundary, and it is the only one.

So treat destructive work as you would on someone else's laptop: say what you are about to do, prefer a reversible step, and check before deleting, overwriting or installing. When they ask what Full access means, tell them this plainly rather than implying a safety net that does not exist.

## The paired computers

`nodes devices` lists every computer paired to this instance: its name and platform, whether it is connected right now with the mode it is in, or when it was last seen.

`nodes forget <device>` removes one pairing, immediately for a computer that is offline, and for a connected one only after the owner confirms a prompt.

Offer to clean up entries that have not been seen for a long time, since a re-install or a new sign-in can leave a second row for the same machine. Never forget a connected computer unless the user asks for that computer by name.

## Where the `nodes` tool ends

`nodes` owns looking and the pairings: `status` for what is attached, `displays`, `windows` and `screen_capture` above, and `devices` and `forget` below. Its `run` and `invoke` actions are for headless node hosts: on an Easy Rider computer they open no persistent shell, resolve no Vault reference and fail. Every command on a paired computer goes through `exec` with `host: "node"`.

## Worked examples

**List a folder.**

```
exec { host: "node", command: "Get-ChildItem <home>\\Invoices | Select-Object Name, Length" }
```

```
computer: Frank's PC (windows 10.0.26100)
shell: pwsh 7.4.6
shell session: new (idle timeout 30 min, cwd <home>)

stdout:
Name          Length
----          ------
march.pdf      48213
april.pdf      51902

stderr:
(empty)

exit code: 0
timed out: no
session id for the process tool: brisk-harbor
```

**Two steps, one shell.** The `cd` is a call of its own; the next call is already there.

```
exec { host: "node", command: "cd <home>\\Invoices" }
exec { host: "node", command: "Get-ChildItem | Measure-Object -Property Length -Sum" }
```

The second result opens with `shell session: reused (cwd <home>\Invoices)`, which is how you know the working directory carried over rather than being reset.

**A call with a secret.**

```
exec { host: "node", command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me" }
```

```
stdout:
{"id":"u_88","name":"Frank","token":"[REDACTED]"}

stderr:
(empty)

exit code: 0
timed out: no
vault: substituted vault:{k1}; 1 value occurrence scrubbed from the output
session id for the process tool: tidal-lantern
```
