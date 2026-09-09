---
name: easy-rider-use
parent: desktop-router
description: "Operating manual for working on any computer paired through Easy Rider, the person's own or another they name: taking a screenshot of a display or a window, reading a window's elements and clicking, typing, scrolling, dragging and drawing in it, listing, reading and writing the folders the owner granted, exec with host node, the shell that persists across calls, inline Vault references, bounded output and paging, and what each refusal means. Load when a computer is connected and you need to see it or act on it."
tier: deferred
tags: [easy-rider, desktop, computer, screenshot, screen, click, type, keyboard, drag, draw, canvas, files, folder, exec, node, shell, powershell, vault, observe-only, change-things, full-access, access-mode]
metadata:
  easy:
    emoji: "⌨️"
disable-model-invocation: true
---

# Working on a computer through Easy Rider

With more than one computer paired, the standing lines name each, and the `node` parameter of `exec` and the nodes tool picks which one; the person's words ("the office PC", "the NAS") say which line they mean. One computer paired needs no `node` at all.

Easy Rider is the companion app on someone's own Windows PC or Mac. When one is reachable from this chat, your prompt carries a standing line for it:

```
[Easy Rider on Frank's PC: Full access, PowerShell 7]
```

The name is the computer, the middle is the access its owner chose, and the last part is the shell it will use. There are four choices, and the two in the middle list what the owner has ticked:

```
[Easy Rider on host.example.com: Off]
[Easy Rider on host.example.com: Observe only: screen, files (Documents r, Projects r)]
[Easy Rider on host.example.com: Change things: screen, act, files (Documents rw, Projects r)]
[Easy Rider on host.example.com: Change things: screen, act, shell, PowerShell 7]
[Easy Rider on host.example.com: Full access, PowerShell 7]
```

Read the line before you plan. `screen` is looking: screenshots, the window list, and `ui_snapshot` and `ui_verify`, which read a window and change nothing. `act` is clicking, typing, keys and dragging. `shell` is commands through `exec`. `files` is the `fs_` actions on the folders in the brackets, and under **Observe only** every one of them is read-only whatever it says. **Off** admits nothing. **Full access** has everything on and nothing to tick, so its line carries no list.

A tool that is not listed is not ticked, and using it comes back as `RIDER_TOOL_NOT_GRANTED` naming the box its owner has to tick. That is a different answer from a mode that is too low, which asks them to raise the mode instead.

No line at all means no computer is attached: load `easy-rider-setup` and help them connect one.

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

A screenshot needs **Observe only** or higher with **See the screen** ticked. Read the middle of the standing line before reaching for one.

Three `oc_nodes` actions, in the order you use them:

- `oc_nodes { action: "displays" }` -- the monitors: id, name, scale, which is primary.
- `oc_nodes { action: "windows" }` -- what is open: window id, title, process, which has focus. `verbose: true` adds bounds and pids.
- `oc_nodes { action: "screen_capture" }` -- the picture. `display` takes an id from the displays list. `window` takes a window id or part of its title, so `"invoices"` finds `Invoices - Excel`; a title matching two windows comes back with both rather than a guess. `maxWidth` shrinks it. Neither given captures the primary display.

`node` names the computer, and matters only when more than one is attached; with several and no name the call lists them instead of choosing.

```
oc_nodes { action: "screen_capture", window: "invoices", maxWidth: 1400 }
```

```
Captured window 331942 "Invoices - Excel" at 1400x875, scale 2, downscaled from 2560x1600.
```

The picture itself comes back too when you can see pictures, and it is written to a file rather than held in the conversation, so looking twice costs you nothing.

What you are looking at is somebody's own desktop, their private mail and open documents included. Say what you are looking for before you take one, and describe what answers the question rather than everything on the screen.

## Acting on the screen

Clicking and typing need **Change things** with **Act on the screen** ticked. Reading the window does not: `ui_snapshot` and `ui_verify` belong to See the screen, so they answer in Observe only too. Elements come first: `ui_snapshot` lists what a window holds, and every input verb acts on a `token` from it.

- `oc_nodes { action: "ui_snapshot", window: "notepad", query: "save" }` -- the window's elements as a table of index, role, label, value and token. `query` keeps the ones whose label contains it, which is how you avoid reading a whole window to find one button. Sixty rows reach you and the header line says when there were more.
- `oc_nodes { action: "input_click", window: 331942, element: "e2" }` -- or `x` and `y`, in the window's own pixels from its top-left, the same pixels a `screen_capture` of that window is in. `button` is left, right or middle.
- `oc_nodes { action: "input_type", window: 331942, element: "e1", text: "March invoice" }`
- `oc_nodes { action: "input_key", window: 331942, keys: "ctrl+s" }` -- modifiers first, one key last.
- `oc_nodes { action: "input_scroll", window: 331942, dy: 3 }` -- lines, positive down and right, one axis per call.
- `oc_nodes { action: "input_drag", window: 331942, from: { x: 120, y: 300 }, to: { x: 480, y: 300 } }` -- a stroke, a slider, or one thing dropped on another. `fromElement` and `toElement` take snapshot tokens in place of either point, `dragPath` is a list of points to travel through on the way, `durationMs` is how long the pointer takes, and `button` is the one held down.

A token belongs to the snapshot it came from. Take a newer snapshot of that window and the old tokens are stale.

Drawing, dragging and anything on a canvas has no accessibility route: use `input_drag`, which takes the foreground because there is no other way to move a pointer, and a drawing of several steps is several short drags rather than one long path.

### Delivered is not done

The one thing a Windows computer can prove is a value written into an element and read straight back. A click, a key, a scroll and a drag are delivered and unproven, and the result says exactly that:

```
input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background, the pointer did not move; verify with ui_verify or ui_snapshot before relying on it.
```

That is an ordinary result, not a failure. What settles it is looking:

- `oc_nodes { action: "ui_verify", window: 331942, exists: { role: "Button", label: "Save" } }` -- one question, one word back: `satisfied`, `unsatisfied` or `unknown`. The other predicates are `valueEquals: { label, value }`, `enabled: { label }` and `selected: { label }`, one per call; with none of them it asks whether the window is still open. `verifyTimeoutMs` gives the answer time to come true.
- another `ui_snapshot`, when you want to see what changed rather than check one thing.

Only a `satisfied` verify or a snapshot showing the change proves an action landed. `unsatisfied` and `unknown` both mean look again, never press again: pressing again is how one click becomes two orders, two emails or two deletions.

### The foreground

Every input verb but `input_drag` runs in the background by default and leaves the person's mouse and keyboard alone. `foreground: true` asks for the real pointer and keyboard, which is a takeover: Easy Rider puts a prompt in front of the person and waits for their Allow once, unless they have switched auto takeover on. Reach for it when a background action will not land, and say why you are asking. `input_drag` is always a takeover and asks for no parameter to make it one, so say what you are about to draw or drag before you call it.

### What bites on Windows

- A hotkey is refused outright on a modern app (Notepad, Settings, Calculator) unless it exposes the accelerator. Click the element instead.
- Text aimed at a window rather than an element does not arrive on those apps. Always pass `element` to `input_type`.
- What "background click" means differs per toolkit, so the answer is in each result rather than in a rule you can carry between apps.

## Files on the computer

The folders in the standing line are the whole of what the `fs_` actions can reach: `Documents rw` is read and write, `Projects r` is read only. No `files (...)` in the line means the owner has granted no folder, and nothing you do with a path will find one; ask them to add it on the connection page.

Paths are absolute, or start with `~`. There is no working directory here the way there is in a shell session, so a relative path is refused before the call leaves.

- `oc_nodes { action: "fs_list", path: "~/Documents" }` -- name, kind and size, folders first. `depth` goes further down, 1 by default; `includeHidden` adds dotfiles. A listing that says the computer stopped early has more in it than you can see: list a subfolder rather than assuming the rest is not there.
- `oc_nodes { action: "fs_stat", path: "~/Documents/march.pdf" }` -- kind, size, modified time, and whether it can be written.
- `oc_nodes { action: "fs_read", path: "~/Documents/notes.txt" }` -- text short enough to read comes straight back. Anything longer, and anything binary, is written to a file on this side and you get its path; open that rather than asking for the file again. `offset` and `maxBytes` read one range, in bytes.
- `oc_nodes { action: "fs_write", path: "~/Documents/notes.txt", content: "..." }` -- replaces the file. `append: true` adds to the end, `createDirs: true` makes missing parent folders. The result says how many bytes landed.

`node` names the computer, and matters only when more than one is attached.

**A read-only grant is a decision, not an obstacle.** When a write is refused, ask the owner to change that grant. Do not reach for `exec` to do the same write through a shell, do not copy the file into a writable folder to edit it there, and do not ask them to switch to Full access so the folder limits stop applying. The person chose read-only for that folder; routing round it is doing the thing they said no to.

## When it refuses

| What you see | What it means |
|---|---|
| `Easy Rider on <computer> is in <mode>; shell commands need Run commands ticked or Full access` (`RIDER_MODE_REFUSED`) | Either the access is below Change things, or it is Change things with Run commands unticked. Ask them to tick **Run commands**, or to choose Full access. Retrying changes nothing. |
| `the user's Easy Rider is in <mode>; this needs Observe only or higher; ask the user to raise it, do not retry` (`RIDER_MODE_REFUSED`) | The access is Off. Ask them to choose Observe only or higher. Retrying changes nothing. |
| `this computer does not offer screen capture; it may be an older Easy Rider or a headless node` | The computer never advertised the verb, so no mode change helps. Say so; do not ask them to change the access. |
| `that display or window is not there any more` (`RIDER_TARGET_NOT_FOUND`) | It closed or moved between the listing and the capture. List displays or windows again and pick from what comes back. |
| `the computer cannot capture its screen` (`RIDER_DRIVER_UNAVAILABLE`) | The OS has not granted screen capture. On macOS the owner grants Screen Recording in System Settings > Privacy & Security and restarts Easy Rider. Wait until they say they have. |
| `the capture failed on the computer` (`RIDER_CAPTURE_FAILED`) | The capture itself failed. One more attempt is reasonable, then tell them. |
| `the user's Easy Rider is in <mode>; this needs Change things or higher` (`RIDER_MODE_REFUSED`) | The access is below Change things. Ask them to choose it, then continue. Retrying changes nothing. |
| `this computer does not offer clicking, typing and scrolling` | An Easy Rider from before it could act on a screen. No mode change helps; say so. |
| `this computer does not offer dragging and drawing` | That Easy Rider clicks and types but does not drag. No mode change helps, and there is no other route to a stroke: say what cannot be done rather than approximating it with clicks. |
| `this action needs the foreground` (`RIDER_TAKEOVER_REQUIRED`) | Ask them to press Allow once on the prompt, or to turn on auto takeover, then retry with `foreground: true`. |
| `the user has taken control; wait for them to hand back` (`RIDER_PAUSED_BY_USER`) | They are driving. Stop acting and wait; say what you were part-way through. |
| `snapshot the window again before acting` (`RIDER_REOBSERVE_REQUIRED`) | They handed back. Look at the window as it is now rather than replaying what you saw before. |
| `snapshot again, the element token is stale` (`RIDER_STALE_ELEMENT`) | The token came from a superseded snapshot. Take a fresh one and use its tokens. |
| `this window does not take background input for that action` (`RIDER_BACKGROUND_UNAVAILABLE`) | That surface drops background input. Retry with `foreground: true`, which asks them to allow it once. |
| `Easy Rider could not confirm the action took effect` (`RIDER_ACTION_UNVERIFIED`) | The action went out and the computer could not prove what it did. Look before anything else: `ui_verify`, or a snapshot or capture of the window. Never repeat the action on the strength of this. |
| `the action failed before anything was delivered` (`RIDER_ACTION_FAILED`) | Often a hotkey the app does not expose. Snapshot the window and click the element instead. |
| `that path is outside the folders the user granted (...)` (`RIDER_FS_OUTSIDE_ROOTS`) | The path is not in any granted folder, and the message names the ones that are. Ask them to add it on the connection page; another path spelling will not get in. |
| `<folder> is read-only; ask the user to change the grant` (`RIDER_FS_READ_ONLY`) | They granted that folder for reading. Ask them to change the grant. Never write it through the shell instead. |
| `there is nothing at that path` (`RIDER_FS_NOT_FOUND`) | Wrong name or wrong folder. List the folder it should be in and read the name from what comes back. |
| `that read is more than the computer will send in one call` (`RIDER_FS_TOO_LARGE`) | Read a range with `offset` and `maxBytes` instead of the whole file. |
| `Easy Rider on this computer does not have <tool> ticked` (`RIDER_TOOL_NOT_GRANTED`) | The mode is already right and that box under it is not ticked. Ask them to tick it. Raising the mode is not the control that fixes this. |
| `exec host not allowed (requested node; tools.exec.nodeHost="deny")` | The operator has forbidden node commands here. You cannot change that setting: say so and continue without the command. |
| `<computer> is paired but disconnected since <time>` | Tell the user which computer went and when, then stop: it comes back only when they open Easy Rider, so retrying or polling does nothing. |
| `exec host=node requires a paired node (none available)` | Nobody has connected a computer. Load `easy-rider-setup` and help them. |
| `exec host=node has N attached computers to choose from` | Ask the person which computer they mean, then pass `node`. |
| `... does not offer Vault substitution` | That companion is too old for inline references. Run it without the secret, or ask them to update Easy Rider. |

## What Full access is

Full access is the person handing you their own account on their own machine. There is no sandbox and no isolation: you can do anything they can do to their files, their applications and their signed-in sessions, and nothing here undoes it. What they chose on that computer's connection page is the boundary, and it is the only one.

So treat destructive work as you would on someone else's laptop: say what you are about to do, prefer a reversible step, and check before deleting, overwriting or installing. When they ask what Full access means, tell them this plainly rather than implying a safety net that does not exist.

## The paired computers

`oc_nodes devices` lists every computer paired to this instance: its name and platform, whether it is connected right now with the access it is on, or when it was last seen.

`oc_nodes forget <device>` removes one pairing, immediately for a computer that is offline, and for a connected one only after the owner confirms a prompt.

Offer to clean up entries that have not been seen for a long time, since a re-install or a new sign-in can leave a second row for the same machine. Never forget a connected computer unless the user asks for that computer by name.

## Where the `oc_nodes` tool ends

`oc_nodes` owns the screen, the granted folders and the pairings: `status` for what is attached, `displays`, `windows` and `screen_capture`, `ui_snapshot`, `ui_verify` and the five `input_` actions, the four `fs_` actions above, and `devices` and `forget` below. Its `run` and `invoke` actions are for headless node hosts: on an Easy Rider computer they open no persistent shell, resolve no Vault reference and fail. Every shell command on a paired computer goes through `exec` with `host: "node"`.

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
