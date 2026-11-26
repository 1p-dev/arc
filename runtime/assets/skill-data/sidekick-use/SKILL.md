---
name: sidekick-use
parent: sidekick-router
description: "Operating manual for a computer, Linux server or browser paired through Sidekick: screenshots, a window's elements, clicking, typing, dragging, the granted folders and exec with a persistent shell; in their browser, snapshots, tabs, the consent prompt and every refusal. Load when you need to see or act on one."
tier: deferred
tags: [sidekick, desktop, computer, server, linux, sudo, root, tmux, no-terminal, systemd, upgrade, restart, reboot, ceiling, screenshot, screen, click, type, keyboard, drag, draw, canvas, files, folder, exec, node, shell, powershell, vault, observe-only, change-things, full-access, access-mode, scroll, window, display, elements, paging, output, refusal, manual, persistent-shell, host, inline, bounded, owner, references, browser, extension, my-browser, page, tab, snapshot, ref, chrome, brave, edge, masking, never-capture, consent, take-control, tabs, switch-tab, open-tab, close-tab]
metadata:
  player-one:
    emoji: "⌨️"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# Working on a computer through Sidekick

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

The manual behind `sidekick-router`, which carries the standing line and the basics. What follows is every parameter, limit and rule, and worked examples. With more than one computer paired, the `node` parameter of `exec` and the nodes tool picks which one; the person's words ("the office PC", "the NAS") say which line they mean. One computer paired needs no `node` at all.

A standing line that reads `Sidekick **in**` is the browser the extension paired, not a computer. It is a different surface with a different tool and different rules, and "In the person's own browser" below is all of it; nothing between here and there applies to one.

The standing line, for reference: `screen` is looking (screenshots, the window list, `ui_snapshot` and `ui_verify`); `act` is clicking, typing, keys and dragging; `shell` is commands through `exec`; `files` is the `fs_` actions on the folders in the brackets, read-only under Observe only whatever it says. Full access has everything on and its line carries no list.

## The call

`exec` with `host: "node"` and a command string. There is no wrapper command, no argv plan and no second tool.

```
exec { host: "node", command: "Get-ChildItem C:\\Users\\sam\\Invoices" }
```

- The command is text, run by a real shell on their machine: PowerShell on Windows (PowerShell 7 when installed, else Windows PowerShell 5.1), the login shell on macOS, bash on a Linux server. Write it the way its owner would type it, in that shell's own dialect.
- `shell` picks another one for a single call: `pwsh`, `powershell`, `cmd`, `bash`, `zsh` or `sh`. Leaving it out uses the computer's default, which is the shell that keeps state across calls.
- `node` names the computer by id or display name. Needed only when more than one is attached. With several and no name, the call refuses and lists them rather than picking one, because a command that ran on the wrong person's computer cannot be taken back.
- `workdir` is a path on that computer. Leave it out and the shell stays where the last command left it.
- `timeout` is seconds, as everywhere else.

## The shell persists

One shell per chat, living on their machine. A `cd`, an exported variable, an activated virtual environment: still there on the next call. So do multi-step work as a sequence of short commands rather than one long chained one.

It closes after an idle period, 30 minutes by default, and every result names the session state: `new`, `reused`, `restarted after the idle timeout` or `restarted after the shell exited`. A restart resets the working directory and everything else the shell held, and the result says so. Read that line before assuming a `cd` from earlier still applies.

The shell runs one command at a time. A command sent while another from this chat is still running in it (one started with `background: true`, or a `yieldMs` run that went to the background) runs in a one-off shell beside it instead, starting in the chat shell's working directory when the gateway knows it and in the computer's default directory when it does not (after a gateway restart, say; pass `workdir` to start elsewhere), and the result opens with `Ran in a one-off shell`, says where it started and names the session it went round. A `cd` or a variable set there does not carry into the chat's shell, and variables set in the chat's shell are not there; the shell closes when its command ends. To keep the chat's state, wait for the running one (`process poll`) or end it (`process kill`) first. If a computer does not answer and the result says its shell may still be holding an earlier command, do not send the same command again: it may yet run there by itself.

## What a result tells you

Nothing is done or dropped silently. Each result carries the computer and platform, the shell and version, the shell session state with its idle timeout and working directory, stdout and stderr both labelled (an empty one says `(empty)` rather than being left out), the exit code, whether it timed out, any Vault references substituted with the number of values scrubbed, and the session id for the `process` tool.

A non-zero exit code is an ordinary result, not a refusal: the command ran and failed, and its stderr is right there.

## Secrets

Write the reference straight into the command, or into an `env` value: `vault:{item-id}`. The gateway resolves each reference you hold a use grant for, the value is substituted on the computer immediately before the command starts, and every exact occurrence of it comes back as `[REDACTED]`.

Two consequences worth knowing before you write the command:

- **Exact match only.** Base64, URL-encode or otherwise transform a secret inside the command and the transformed form will not be scrubbed out of the output.
- **No `player-one-vault` wrapper.** That launcher does not exist on a paired computer, and a command that invokes it is refused with a message saying to drop it. Unlike every other exec host, references in the `env` parameter are resolved here, because the companion substitutes environment values too.

## Long output

The result shows 20,000 characters of stdout and stderr combined, with stderr guaranteed up to half of that so a chatty stdout cannot bury the line that explains a failure. The rest of the run stays pageable for 30 minutes.

When something was cut, the marker says which limit cut it and what to do about it:

```
[output truncated: showing first 20,000 of 812,340 chars; process log sessionId=brisk-harbor offset=1247 reads the rest (offset and limit count lines, not chars), retained for 30 min]
```

- Page it with the offset the marker names: `process { action: "log", sessionId: "brisk-harbor", offset: 1247, limit: 500 }`. **`offset` and `limit` count LINES, not characters**, which is why the marker names the offset rather than leaving you to work it out from the character counts beside it; passing a character count lands past the end of the log and reads back as if nothing were retained. Keep going with the offset plus the lines you just read. Every result ends with the session id to use.
- `maxOutput` raises what one call shows, up to the tool's cap. It also caps what the computer sends, so a small value discards the rest at the source and there is then nothing to page.
- For a long job, use the exec tool's ordinary `background: true` or `yieldMs`, which stream output into the same session id; then `process poll` and `process log`. `background: true` hands the run over the moment it starts; `yieldMs` waits that long for it first and returns the finished result instead if it lands in time, exactly as it does on the gateway. `process kill` on a node run closes the whole shell session, so the next command starts in a fresh shell with the working directory reset.
- **Two at once, or anything you will report on when it ends:** start each with `background: true`; the second runs in a one-off shell beside the first, as above. Each run's exit comes back to this chat as an "Exec completed" event, so you hear when it ends with no timer, and `process log` reads it. A program you launch from the command yourself (`Start-Process`, `start`, `&`, `nohup`) is not one of those runs: nothing reports its exit or keeps its output, and on Windows a `Start-Process ... -WindowStyle Hidden` from this shell can return at once having started nothing, with no error. When you do need one, add `-PassThru` and redirect its output to a file, then check `HasExited` and the file a few seconds later, so that you know it started before you say it is running.
- A clause saying the computer capped the output means those bytes never crossed the wire and no amount of paging will find them. Re-run with a filter.
- After the retention window the session is swept and `process log` says the output is no longer retained. That is an expired id, not an invented one: do not re-run a command that already did its work on someone's machine.

## On a Linux server

A line that names an account and a sudo state, `[Sidekick on web-01: Full access, bash, as sidekick, sudo without a password]`, is a Linux server running Sidekick as a service: a shell and Files, no screen, nobody logged in. Under Change things it lists what is granted, `shell, files (app rw)`. A server never offers `screen_capture`, `ui_snapshot` or the `input_` actions, whatever its access, so do not try them. Four things differ from a desktop.

- **Root is `sudo -n`, never a bare `sudo`.** There is no terminal for sudo to ask a password on, so a bare `sudo` hangs until the call times out, where `-n` fails at once and says why. The line says what to expect: `sudo without a password` is every command, `for some commands` is the list `sudo -n -l` prints, and `no sudo` is none. Sudo is checked when the server connects and every 15 minutes, and the line follows. The account is root wherever sudo answers, so treat a root command as Full access asks below, and run each as its own `sudo -n` command so it lands in the server's sudo log under its own name.
- **No terminal, and what outlives what.** Commands run without one. A program that insists on a terminal runs under `script -qec '<command>' /dev/null`, and anything long-lived or interactive goes in `tmux`, which, like work started with `nohup`, outlives the shell when it closes from idling. It does not outlive a stop: Off, a pause, a sign-out, Forget or Revoke on the Devices page and any stop or restart of the service end everything you started, `tmux` included.
- **Restarting the service or the machine ends this session.** `sudo -n systemctl restart sidekick`, a reboot, or anything that stops the service cuts the connection the request came from, so the result of that command may never arrive and the chat waits until the server's line comes back; the next command starts a fresh shell. Say so before you do it, and make it the last step. Never `systemctl stop` or `disable` it: a stopped service stays stopped until root starts it again, and nothing from here can.
- **Upgrading Sidekick is safe from here.** `sudo -n apt-get upgrade` or `sudo -n dnf upgrade` can run in this shell. The package asks the service to restart once no command is running, so your command finishes first; a moment later the connection drops and comes back by itself with a fresh shell, and anything left in `tmux` has ended. Until then `sidekick status` shows a Restart line.

`sidekick status` needs no sudo and says where the access, the ceiling, the folders and sudo stand, and names any Problem (`--json` for a script). Run it when a file call is refused or the line surprises you.

**A refusal on a server names a command, not a control.** There is no connection page and no tick; the sentence says what to ask for. A shell or a file write refused: root runs `sudo sidekick access change`. A path outside the granted folders, or a write into one granted read only: root adds a `[[folder]]` entry to `/etc/sidekick/access.toml`, a full `path` and `access = "r"` or `"rw"`; a folder with no `access` line is read only. The server's own sentence also offers Full access for a folder: ask for the entry instead, as the read-only rule below says. Under Observe only every folder is read only. Nothing gives a server a screen. Tell the person which, then stop: do not retry. You hold sudo, so you could raise your own access, lift a pause with `sudo sidekick resume` or edit that file, and Sidekick is no sandbox against it. Do not: those are limits the person set, and moving them is making their decision for them. Lowering the access is fine when they ask.

## Seeing the screen

A screenshot needs **Observe only** or higher with **See the screen** ticked. Read the middle of the standing line before reaching for one.

Three `oc_nodes` actions, in the order you use them:

- `oc_nodes { action: "displays" }` -- the monitors: id, name, scale, which is primary.
- `oc_nodes { action: "windows" }` -- what is open: window id, title, process, which has focus. `verbose: true` adds bounds and pids.
- `oc_nodes { action: "screen_capture" }` -- the picture. `display` takes an id from the displays list. `window` takes a window id or part of its title, so `"invoices"` finds `Invoices - Excel`; a title matching two windows comes back with both rather than a guess. Neither given captures the primary display. On Sidekick 1.1.1 and later you also choose its shape: `maxLongEdge` (px), `format` (`jpeg` or `png`), `quality` (1 to 100, JPEG) and `region` (`{x, y, width, height}` in the window's own pixels, cropped at full resolution). Left out, it is a JPEG at quality 80 at the largest size you read, so its pixels are the window's.

`node` names the computer, and matters only when more than one is attached; with several and no name the call lists them instead of choosing.

```
oc_nodes { action: "screen_capture", window: "paint" }
```

```
Captured window 921452 "Untitled - Paint" at 1669x893, JPEG 80, 178 KB.
Image pixels are window pixels: use them as they are.
```

The picture itself comes back too when you can see pictures, and it is written to a file rather than held in the conversation. The second line says how the image maps onto the window. When the image is smaller than the window it gives the scale and a `capture` id: pass that id with the image's own x and y to `input_click`, `input_drag` or a step, and Sidekick maps them onto the window, so you never do the sum. Only a window's capture works this way, not a display's, whose line gives the formula instead. Sidekick keeps the last 32 captures; an id it no longer holds, or a window resized since its capture (`capture_stale`), is refused with nothing sent: take a new capture and use its id. An older Sidekick answers "update Sidekick (1.1.1 or later)" to `capture` and `region`; until then use the line's formula.

Choose the picture by what you need from it, since every one crosses the person's connection:

| You want to | Ask for |
|---|---|
| Know whether something happened | No picture: `ui_verify`. If you must look, `maxLongEdge: 800`, `quality: 60`. |
| Find where to click or draw | The default (JPEG at your limit), then act with its `capture` id. |
| Read small text | A `region` around it at full resolution, `format: "png"` or `quality: 90`. |
| Show the person | `format: "png"`, `maxLongEdge: 2576`, and say it is for them. |

A slow link changes the defaults by itself: when captures crawl, the result says so and asks for smaller ones (1280 px, JPEG 60). Take fewer and smaller pictures then, and lean on `ui_verify` and snapshots.

What you are looking at is somebody's own desktop, their private mail and open documents included. Say what you are looking for before you take one, and describe what answers the question rather than everything on the screen.

## Acting on the screen

Clicking and typing need **Change things** with **Act on the screen** ticked. Reading the window does not: `ui_snapshot` and `ui_verify` belong to See the screen, so they answer in Observe only too. Elements come first: `ui_snapshot` lists what a window holds, and every input verb acts on a `token` from it.

### One call per step

Give the action the check that proves it and `snapshotAfter: true`. All three run and one result comes back.

```
oc_nodes { action: "input_click", window: 331942, find: { role: "Button", label: "Save" }, exists: { role: "Button", label: "Saved" }, snapshotAfter: true }
```

```
found Button "Save" (s00000002:4); input.click delivered via accessibility (unverifiable) on window 331942 "Report - Word" (element s00000002:4), background; check satisfied: Button "Saved" is there.

window 331942 "Report - Word" (WINWORD.EXE), snapshot s00000003: 34 elements.

index  role    label      value  token
...
```

The check is the one `ui_verify` takes (`exists`, `valueEquals`, `enabled` or `selected`, one per call, with `verifyTimeoutMs` for how long it may take to come true), and `snapshotAfter` takes `query` and `maxElements`. Pick the check whose answer decides your next move.

- `find` replaces `element` on `input_click` and `input_type` when you hold no token. The label matches as a case-insensitive substring, an exact label wins over one, and exactly one match is acted on: none or several sends nothing and lists what it found.
- `role` is the computer's own name for the control and differs between Windows and a Mac, so take it from a table rather than guessing it. A role on its own is a whole `find` when the window holds one element of that role, which is how you reach a Mac text area, whose label is its own text.
- The table comes back whatever the check said, with fresh tokens: act on those next, with no snapshot call between steps.
- An `input_type` that answers `confirmed` has already read the value back, so give it no `valueEquals`. Check what the typing should cause instead.
- A check whose element matches nothing answers `unsatisfied` for `exists` and `unknown (target_missing)` for the other three: the action did not work, or the element is named differently or has gone. Read the table rather than pressing again.
- `unknown (untrusted_source)` means the computer will not vouch for that control's value; the new Notepad's editor is one. Waiting does not change it: read the value in the table.
- When the check or the table could not be run, the result says so and the action still stands: look again, never send it a second time.

### Several steps in one call

`input_steps` runs up to 16 steps on one window in one call, in order: clicks, typing, keys, scrolls and drags. Batch the steps whose targets you can name before you see what the step before them shows, like a form's fields and then its Save. Split the list where the next step depends on what the last one shows, like a search and then one of its results, so that you choose with the results in front of you.

```
oc_nodes { action: "input_steps", window: 331942, steps: [
  { kind: "type", find: "the first name field", text: "Ada" },
  { kind: "type", find: "the email field", text: "ada@example.com" },
  { kind: "click", find: "the Save button" }
], exists: { label: "Saved" }, snapshotAfter: true }
```

```
1. found Edit "First name" (s00000004:2) for "the first name field" (typesafe/jev-1.13.0, 0.94); input.type confirmed via accessibility on window 331942 "Customer - CRM" (element s00000004:2), background, evidence value_readback.
2. found Edit "Email" (s00000004:3) for "the email field" (typesafe/jev-1.13.0, 0.97); input.type confirmed via accessibility on window 331942 "Customer - CRM" (element s00000004:3), background, evidence value_readback.
3. found Button "Save" (s00000004:9) for "the Save button" (its label matched exactly); input.click delivered via accessibility (unverifiable) on window 331942 "Customer - CRM" (element s00000004:9), background.

Check satisfied: "Saved" is there.

window 331942 "Customer - CRM" (Crm.exe), snapshot s00000005: 28 elements.
...
```

- Name every element a step clicks or types into, with `find` in words ("the email field") or with `element`, a token from your last `ui_snapshot` of that window, so that the text lands in that field and nowhere else: text aimed at no element goes to whatever has the keyboard, and with a dialog up that is a field behind it. `find` also takes `{role, label}`, matched as on `input_click`.
- A `find` reads the window again, which makes the tokens you hold stale, so a list puts its token steps before its first `find`, or names everything with `find`. Each step is found just before it runs, so a field that only appears after an earlier step, such as the next page of a wizard, is found too.
- A step that may pay, order, send, delete or publish goes last, so that nothing runs after it unseen. A click before the last step is checked first, and one that would commit, or that cannot be checked, is not pressed. An Enter key (also ctrl+enter, cmd+enter and numpad enter) or typed text with a line break, a replace's included, may only be the last step: anywhere earlier the list is refused before anything is sent. Drags are not checked, so a drag onto a bin goes last too.
- A `find` that no one element clearly answers sends nothing for that step and names the closest elements with their tokens.
- Before every step the windows are listed, and the list stops and shows you the window in the way when one stands in front of yours: on Windows a dialog over it or a window it owns, on a Mac any other window of the same app. It stops too when a new window of the app opens. Answer the dialog, close the other window, or send the steps to it.
- The result has a line per step (delivered, failed, not sent or not run, with the reason) and says where it stopped. The answer to a stop is to look again and send only what is still to do, never the whole list again: the steps before the stop were delivered.
- The check and `snapshotAfter` come once, after the last step. The check runs only when every step was delivered; the snapshot comes whenever something was.
- `foreground: true` beside `steps` applies to every step, or put it on one step. The first foreground step may put the prompt up, and the person's Allow once covers the rest of the list.

Several input calls in one turn run one at a time, in the order you wrote them, and once one fails the inputs after it in that turn are not sent ("Not executed: an earlier action in this turn failed."). A list in one call is the better shape: it says exactly where it stopped and why.

### The verbs

- `oc_nodes { action: "ui_snapshot", window: "notepad", query: "save" }` -- the window's elements as a table of index, role, label, value and token. `query` keeps the ones whose label contains it, which is how you avoid reading a whole window to find one button. Sixty rows reach you unless `maxElements` asks for more, up to 300, and the header line says when there were more.
- `oc_nodes { action: "input_click", window: 331942, element: "e2" }` -- or `x` and `y`, in the window's own pixels from its top-left, or in a capture's image pixels with `capture: "cap-17"`. `button` is left, right or middle.
- `oc_nodes { action: "input_type", window: 331942, element: "e1", text: "March invoice" }`
- `oc_nodes { action: "input_type", window: 331942, element: "e1", text: "150", replace: true }` -- sets the field to the text instead of typing into it, and `text: ""` clears it. This is how to clear or overwrite a field: never select its text first. It needs `element` or `find`, and always runs in the background, so never with `foreground`. On a drop-down it chooses the option with that text, and an option the list does not have is refused with the ones it has. A Mac and a Windows drop-down read the value back (`confirmed`); a plain Windows field answers `unverifiable`, so give it a `valueEquals` check. A type step in `input_steps` takes `replace` too.
- `oc_nodes { action: "input_key", window: 331942, keys: "ctrl+s" }` -- modifiers first, one key last.
- `oc_nodes { action: "input_scroll", window: 331942, dy: 3 }` -- lines, positive down and right, one axis per call.
- `oc_nodes { action: "input_drag", window: 331942, from: { x: 120, y: 300 }, to: { x: 480, y: 300 } }` -- a stroke, a slider, or one thing dropped on another. `fromElement` and `toElement` take snapshot tokens in place of either point, and `button` is the one held down. `dragPath` takes 2 to 500 points in window pixels in place of `from` and `to`: the whole stroke, pressed at the first point and released at the last, for a curve, a signature or a shape. `durationMs` is how long the whole stroke takes, 400 by default and 10000 at most.

A token belongs to the snapshot it came from. Take a newer snapshot of that window and the old tokens are stale.

An element that reads disabled cannot be clicked, typed into or replaced: the call is refused with nothing delivered, so do what the window needs first. A refusal that starts "update Sidekick" names what this computer's Sidekick is too old for (`dragPath`, `replace`, `capture` or `region`) and sent nothing for it: tell the person, and until they update, do what it says instead.

Drawing, dragging and anything on a canvas has no accessibility route: use `input_drag`, which takes the foreground because there is no other way to move a pointer. A curve or a shape is one `dragPath`; a drawing of separate strokes is one drag each, so that you can look between them. On Windows a drag whose first point another window covers is refused with nothing drawn: look at what is in the way first. Paint and other XAML canvases ignore background clicks, so on a canvas pass `foreground: true` to a click too (a colour, a tool, a point to fill). A click step and a drag step take points as well, so "pick the brush, then draw" is one `input_steps` list with `capture` beside it.

### Delivered is not done

The one thing a Windows computer can prove is a value written into an element and read straight back. A click, a key, a scroll and a drag are delivered and unproven, and an action that carried no check says exactly that:

```
input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background, the pointer did not move; verify with ui_verify or ui_snapshot before relying on it.
```

That is an ordinary result, not a failure. A `satisfied` check or a snapshot showing the change is what proves it landed. `unsatisfied` and `unknown` both mean look again, never press again: pressing again is how one click becomes two orders, two emails or two deletions.

The two verbs stand alone as well, for a look that belongs to no action:

- `oc_nodes { action: "ui_verify", window: 331942, exists: { role: "Button", label: "Save" } }` -- one question, one word back: `satisfied`, `unsatisfied` or `unknown`. With none of the four predicates it asks whether the window is still open.
- `oc_nodes { action: "ui_snapshot", window: 331942 }`, to see what changed rather than check one thing.

### The foreground

Every input verb but `input_drag` runs in the background by default and leaves the person's mouse and keyboard alone. `foreground: true` asks for the real pointer and keyboard, which is a takeover: Sidekick puts a prompt in front of the person and waits for their Allow once, unless they have switched auto takeover on. Reach for it when a background action will not land, and say why you are asking. `input_drag` is always a takeover and asks for no parameter to make it one, so say what you are about to draw or drag before you call it.

### What bites on Windows

- **Load `windows-powershell` before the first command** whenever PowerShell is the shell. Its quirks fail quietly (`$w` and `$W` are one variable, there is no `grep`), and checking what a script made comes before relying on it.
- A hotkey is refused outright on a modern app (Notepad, Settings, Calculator) unless it exposes the accelerator. Click the element instead.
- Text aimed at a window rather than an element does not arrive on those apps. Always pass `element` to `input_type`.
- Clear or overwrite a field with `input_type` and `replace: true`. Do not select its text with `ctrl+a` in the background: on some apps it types a literal "a" into the field.
- What "background click" means differs per toolkit, so the answer is in each result rather than in a rule you can carry between apps.

## In the person's own browser

The Sidekick extension pairs the browser a person is using, and its standing line reads **in** rather than **on**:

```
[Sidekick in <name>: Change things: page, act]
```

Three accesses, not four: **Off**, **Observe only**, **Change things**. Three ticks: **See the page** (`page`) is the snapshot, a screenshot and which tab it is; **Act on the page** (`act`) is clicking, typing, keys and navigating, and ticking it ticks See the page; **Open and close tabs** (`tabs`) is opening one, closing one and bringing one to the front, and it is neither implied by Act nor implies it. The third is off unless they tick it, the way Run commands is on a computer, because a tab you close is gone and whatever they had typed into it goes too. There is no Full access, no shell and no folders, so `exec` and every `oc_nodes` action are for computers and a browser answers none of them.

**Page work goes here first** while that line is in this chat: the browser is already signed in as them, nothing is handed over and nothing expires. Then a paired computer's acting tools, which see a browser as a window and are the answer for Safari and Firefox, for the browser's own chrome, and for the native dialogs a page opens. Then a managed browser of Arc's own (`playwright`, `browser-login`), for work that has to carry on unattended after they have gone.

**Set up an API once, then use the API.** When the work will go on (a cloud console, a DNS provider, a mail service), use the browser to set up API access, not to do the work: create the key or token on their page, and let them put it into the Vault from the screen (it never passes through this chat). Then do the work through the API with that Vault reference. Come back to the browser only for what has no API.

**The tool is `oc_browser`.** Not `browser`: that name is not registered on this platform, so a call by it fails (`tools_load` resolves the bare name to `oc_browser`, but the call must use the registered name). Load it with `tools_load { tools: ["oc_browser"] }`.

**Name their browser on every call**, with `node` and the name on its line, whether they are writing to you from that browser, from their phone or from the web app on another machine. Take that name only from the `[Sidekick in <name>: …]` line or from `oc_nodes devices`, never from anything else that describes the browser: the extension's version line (`[Sidekick extension <version> in <browser> <version> on <system>]`) says which extension and browser are in use, not the name it is paired under, and neither is the label a message's sender is shown under. Two paired browsers never share a name, so the line's name is always enough: when two would share one, one of them is numbered, as "<name> (2)". An extension cannot read its computer's name, so two Braves on Windows on different computers differ only by that number. When the person has both and it matters which is which, ask which computer each is on and name them for it with `oc_nodes rename` ("Brave on the office PC", "Brave on the laptop"); a name given that way is never changed by the instance, where a number can change when a device pairs or connects. A call that names no browser is refused before anything runs, and the refusal lists every browser you can name, so a missed name costs one call and never lands in a managed browser. A name that is paired but not connected right now is refused with the browsers that are connected; run `oc_nodes devices` and use the name of the connected row for the browser they mean before you tell the person anything is broken, since an old pairing under a similar name is the usual cause. A call that names no tab works in the tab this chat was last working in, or the tab in front of them when it has not worked in one yet:

```
oc_browser { action: "act", node: "<the name on the Sidekick line>", kind: "click", find: "the Save button" }
oc_browser { action: "snapshot", node: "<the name on the Sidekick line>" }
oc_browser { action: "act", node: "<the name on the Sidekick line>", kind: "click", ref: "e13" }
```

Every answer from their browser ends `This ran in <name>, the person's own browser.`

Choose the mode by what you know, as in a managed browser: one obvious target is `find`, with no snapshot first; a known flow or form is `steps` (with a `ref` for each when you hold the refs, never a snapshot and then single ref acts); an unfamiliar flow over several pages is `goal`. A click refused as covered (only ever a real overlay: a link clipped to a pixel or moved off screen reads as hidden) gets one dismissal of what covers it and a retry from `find` and `steps`; never get past it with `evaluate`. `find` names the element in words and needs no snapshot first, the same as in a managed browser; `steps` does a login or a form in one call, and `expect` says what the page should then show, so the result confirms it without a snapshot. A snapshot with `read` asks one question and returns the passage that answers it, not the page. A tab you have just opened may not be attached yet, and a ref can go stale when the extension attaches to the tab again: locate looks again and retries once for both. Read the page with a snapshot.

### What is different here

- **You are told which tab they are on, without asking.** While their panel is open, the standing surfaces line carries `looking at <title> (<host>)` for their browser, and it follows them as they switch tabs. That is a read of the tab list, not of the page: nothing is attached, no prompt was raised and no banner is up. Use it to answer "what am I looking at?" and to know which page they mean, and take a snapshot when you need what is actually on it. It is absent when there is nothing to say, which their pause, an Off connection and a site on their never-capture list all are, so an absence is never evidence that they are not in front of the browser.
- **One tab at a time, and you may say which.** `tabs` lists every ordinary tab in every window they have open, and listing attaches nothing and raises no prompt. Each row says which window it is in, whether it is that window's selected tab (`active`, always known) and whether it is the tab the person is looking at (`inFront`, set only where the browser said which window has focus). When no window has focus, nothing is marked `inFront` and the answer says so: read `active` and say which tab you mean rather than assuming. Pass a row's `targetId` to work in that tab; pass none and it is the tab THIS chat was last working in, or the tab in front of them when this chat has not worked in one yet. Another chat's tab is never inherited, so a new chat starts where the person is looking. Naming another tab moves the one attachment, which refuses every ref from the snapshot before it. Tabs on a site they never let Arc see are not in the list and are not counted, because counting them would name the site. A refusal naming a tab id is not proof the tab has closed: list the tabs again, and say it has gone only when it is no longer there.
- **Opening, closing and switching a tab needs its own tick.** With **Open and close tabs** on: `open` puts a page in a new background tab, `focus` brings a tab to the front, `close` closes one. Without it they are refused and the refusal names the tick; a line that does not list `tabs` is not that refusal, so try the call before saying it is off. A tab opens in the background deliberately: being allowed to open a page is not being given their screen. Ask before closing a tab you did not open.
- **On a heavy application page, look before you aim.** A site like X or a console builds its own markup, and the label an outline shows is rarely the attribute a selector wants: guessing `aria-label` and `nth-of-type` in turn costs a minute a go. One `evaluate` that reports the tags, roles and test ids under the region you care about tells you what is really there, and the selector after it lands first time. Measured on x.com, 2026-09-20: four failed guesses, then two evaluates, then a click that worked.
- **A selector scopes a snapshot too.** On a page too big to read whole, pass a selector and the outline comes back for that part alone, with the page's own refs, so `e7` from it is the same `e7` and clicks. Do this rather than reading a heavy page with script.
- **Act by ref first, by selector when the outline does not reach it.** Snapshot, then act on the refs it gives: that is the path their extension serves itself, in one round trip. What the outline leaves out is not out of reach. A date picker drawn as plain cells, a canvas, a custom control a site never labelled: act on it by CSS selector and the call is reissued over the whole DevTools protocol, where it is found the way the browser's own developer tools find it. You ask for none of that and the answer does not say which path served it. What it costs is Change things with **Act on the page** ticked, and the refusal says so if it is not. Do not work around a page you can see but cannot reach by ref, and do not fall back to guessing at the site's own URLs before you have tried a selector.
- **Not every link in an outline can be clicked, and the first ones usually cannot.** The outline is the page as a screen reader hears it, so it lists links nobody can see: "Skip to main content", "View keyboard shortcuts", "Skip to footer". Large sites put them first, which makes them exactly what "click any link" reaches for. Clicking one waits out its timeout and fails, saying the element is on the page but hidden (an extension from before 2026-11-14 says it cannot be acted on, and an older one says "not found or not visible. Run a new snapshot"). **That is the page, not a fault, and not a stale ref:** a new snapshot hands back the same ref and it fails the same way, so do not retry it, do not change path and do not report a bug. Choose a link with visible words in the body of the page, such as a navigation item or a headline. Measured on x.com and ryanair.com on 2026-09-21, where the first link failed every time and a navigation link clicked at once.
- **They may be asked first.** A request no standing allowance covers puts a prompt in front of them naming the tab, and they answer **Allow once**, **Allow always** or **Deny**. An Allow once covers the run, standing for two minutes past the last request it let through, so expect one prompt and not one per call. A Deny is an answer, not a failure: say what you wanted the page for and leave it with them.
- **Some sites are never seen.** A site on their never-capture list is refused before anything attaches. The refusal names that site and no other, and the rest of the list is theirs: do not ask what is on it.
- **A screenshot is a JPEG at quality 80 by default** from an extension that says it shapes captures, at the largest size you read. It takes the same `maxLongEdge`, `quality` and `region` as a desktop capture (`region` in the viewport's CSS pixels), and `type: "png"` for a lossless one; its line says the size and the CSS pixels per image pixel. You act here by ref, so a screenshot is for looking, not aiming.
- **Secrets come back masked.** Passwords, one-time codes and card numbers read `[masked]` in the snapshot. A screenshot still shows a code or a card number as typed, and a code a site prints as ordinary text is not in a field to mask. It is a reduction, not a guarantee.
- **The path is chosen per call, and the deeper one carries no mask.** A read their extension serves itself goes over it in one round trip and is masked as above, which is what Observe only can serve. A call it does not serve is reissued over the whole DevTools protocol, which needs Change things with Act on the page: the page then reads as the browser's own developer tools read it, passwords and one-time codes included. You choose neither; the same prompt and the same banner stand in front of both.
- **The page is let go two minutes after the last request**, the same two minutes an Allow once stands for, so the attachment lives exactly as long as the permission that admitted it. The browser's "is debugging this browser" banner is up while it is held and comes down with it. Refs belong to the attachment they came from, so a ref older than that is refused rather than misapplied; the answer is always a fresh snapshot and never the same call again.
- **They can take control at any moment**, by cancelling that banner or pressing Stop in the panel. Everything is refused until they hand back, and the first act after a hand back is refused until you have taken a new snapshot, as on a computer.

### Snapshot the whole page first

On a site you do not know, ask for the snapshot with no filters at all. A small `depth` on a deeply nested site keeps nothing: measured on x.com on 2026-09-20, where `depth=3` against seventeen levels of nesting answered with no elements, and the blank was read as a page that could not be seen. A filter that empties a readable page now says so and names how deep the page really is, so read that line rather than concluding the tab cannot be driven. Filters are for trimming a page you have already looked at.

### When a browser refuses

| Code | What to do |
|---|---|
| `SIDEKICK_MODE_REFUSED` | The access is too low, or everything is paused. The message names the entry to choose. Ask them to choose it on the connection in the Sidekick panel, or to turn the pause off. |
| `SIDEKICK_TOOL_NOT_GRANTED` | The access is already right and that box is not ticked; `details.tool` names it, `page`, `act` or `tabs`. Ask them to tick it. Raising the access is not the control that fixes this. |
| `SIDEKICK_TAKEOVER_REQUIRED` | They denied the prompt, or nobody answered it. Say what the page is for and ask them to press **Allow once**, or **Allow always** if they would rather not be asked again. |
| `SIDEKICK_SITE_NEVER_CAPTURED` | The site is on their never-capture list and nothing was read. **The refusal names the site and tells you nothing else: not the title, not what is on the page, not which part of the site they are on.** Say that you cannot see it and name the site; do not say what the page is, and never state a title you have not read. A refusal answered with a confident description reads to a person as proof their list failed, and on 2026-09-20 one did exactly that. Only they can take the site off the list, in the Sidekick panel. Ask, or do the work another way. |
| `SIDEKICK_PAGE_NOT_ATTACHABLE` | The tab is one no extension may attach to: the browser's own pages (`chrome://`, `brave://`), the Web Store, another extension's page. Ask them for an ordinary web page. |
| `SIDEKICK_PAUSED_BY_USER` | They have taken control. Stop, and say what you were part-way through. |
| `SIDEKICK_REOBSERVE_REQUIRED` | They handed back and the page may have moved. Take a fresh snapshot before acting. |
| `SIDEKICK_STALE_ELEMENT` | Those refs came from a snapshot taken before the current attachment. Take a fresh snapshot and use its refs. |
| `SIDEKICK_ACTION_FAILED` saying the element is on the page but **hidden**, or `not found or not visible` on a ref you have just been given | Usually a link only a screen reader can see. The ref is good. Do not take another snapshot for it; act on a different, visible element. |
| `SIDEKICK_ACTION_FAILED` saying the element is **covered** by a named element (it starts with `[covered]`) | A pop-up, banner or the browser's own prompt (a password manager's "save password") sits on it. With `find` or `steps` the tool already asked the page what covers it, pressed the control that dismisses it and clicked again, and says so; when it says nothing was pressed, dismiss it yourself (press its own control, never one that would pay or sign you up) and click again. |
| `SIDEKICK_ACTION_FAILED` saying the element **cannot be reached where it is** (outside the visible area) | Playwright already scrolled to it, so scrolling again changes nothing: choose a different element. |
| `SIDEKICK_UNKNOWN_COMMAND` | A route or an act kind their extension does not serve itself. Most of these never reach you, because the call is reissued over the whole DevTools protocol instead; what is left is what a browser genuinely has no answer for. The message says why. Do it another way, or ask them to. |

Every one of them names the browser it came from, so with two paired you can say which refused.

### When only the computer is paired

A computer's line and no `Sidekick in <browser>` line means the only way into their browser's pages is the acting tools, which see the browser as a window: a click at a time, no outline of the page and none of `find`, `steps` or `expect`. Say so once, and offer these in this order.

1. **Install the Sidekick extension.** This is the answer, and the one to recommend. It reaches the browser they already use, signed in as them, with the page's outline, one call per action, secrets masked, a prompt before a page is used, the browser's own banner while Arc is on the page, and Stop. It takes a minute: `sidekick-setup`, The browser extension.
2. **A separate browser of its own, driven from their computer.** This needs Full access, because it runs in their shell, and you set it up yourself. Install the newest Playwright in a folder of its own (`npm i playwright@latest`, then `npx playwright install chromium`). It needs Node: if `node --version` finds none, ask before installing it (`winget install OpenJS.NodeJS.LTS` on Windows, the installer from nodejs.org on a Mac). Then start a browser from a short script with `--remote-debugging-port=9222` and a new `--user-data-dir`. Playwright's own Chromium is the simplest. Their installed Chrome, Brave or Edge works the same way, because a new profile folder is not the everyday profile a browser protects. Either way it is a fresh profile signed into nothing, like this instance's managed browser, but on their machine: it reaches their local network and browses from their address. Keep the port on `127.0.0.1`, and close that browser when the work is done.
3. **Not recommended: their own signed-in Chrome or Brave, over the browser's own remote debugging.** It reaches the browser they use, signed in as them, from their computer's shell, once they turn it on in the browser and allow each connection. It has none of Sidekick's protections: no masking, no never-capture list, no access ticks, no Stop. Offer it only when they want their own browser and will not install the extension, and load `sidekick-browser-debugging` first, which has Chrome and Brave separately.

On route 2 you write Playwright yourself, in short scripts through `exec`: the `oc_browser` tool, `find`, `steps` and `goal` do not reach a browser this way. Installing Node and Playwright and starting a separate browser are yours to do, with their OK. Open a tab of your own rather than using theirs, and disconnect at the end without closing the browser.

**Why Arc cannot simply use their browser,** when they ask: it is the browser protecting them, not a limit Arc chose. Browsers deliberately refuse to be driven by other programs, because a program that could drive one would have every account it is signed into. Chrome and Brave let one in only when the person turns it on in the browser and allows the connection, and an extension, behind the browser's own permission and its "is debugging this browser" banner, is the way in that works in every Chromium browser.

## Files on the computer

The folders in the standing line are the whole of what the `fs_` actions can reach: `Documents rw` is read and write, `Projects r` is read only. No `files (...)` in the line means the owner has granted no folder, and nothing you do with a path will find one; ask them to add it on the connection page (on a server, as a `[[folder]]` entry, above).

Paths are absolute, or start with `~`. There is no working directory here the way there is in a shell session, so a relative path is refused before the call leaves. On a Linux server write absolute paths: `~` is the `sidekick` account's own home, `/var/lib/sidekick`, where Sidekick keeps its state, and not the person's.

- `oc_nodes { action: "fs_list", path: "~/Documents" }` -- name, kind and size, folders first. `depth` goes further down, 1 by default; `includeHidden` adds dotfiles. A listing that says the computer stopped early has more in it than you can see: list a subfolder rather than assuming the rest is not there.
- `oc_nodes { action: "fs_stat", path: "~/Documents/march.pdf" }` -- kind, size, modified time, and whether it can be written.
- `oc_nodes { action: "fs_read", path: "~/Documents/notes.txt" }` -- text short enough to read comes straight back. Anything longer, and anything binary, is written to a file on this side and you get its path; open that rather than asking for the file again. That file is for your own use and is not attached to the person's chat; send it with the message tool when they should have it. A read with no `offset` or `maxBytes` takes the whole file, up to 8 MiB; a bigger file comes back cut, with a line giving the size and the offset to read on from, and `offset` and `maxBytes` (at most 8 MiB) read one range, in bytes.
- `oc_nodes { action: "fs_write", path: "~/Documents/notes.txt", content: "..." }` -- replaces the file. `append: true` adds to the end, `createDirs: true` makes missing parent folders. The result says how many bytes landed.

`node` names the computer, and matters only when more than one is attached.

**A read-only grant is a decision, not an obstacle.** When a write is refused, ask the owner to change that grant. Do not reach for `exec` to do the same write through a shell, do not copy the file into a writable folder to edit it there, and do not ask them to switch to Full access so the folder limits stop applying. The person chose read-only for that folder; routing round it is doing the thing they said no to.

## When it refuses

Every refusal names its cause and `sidekick-troubleshoot` has each one with its fix; a browser's own are in the table above, and a server's name a command for someone with root to run ("On a Linux server"). The two to tell apart on sight, on either surface: `SIDEKICK_MODE_REFUSED` names a mode the person has to choose, `SIDEKICK_TOOL_NOT_GRANTED` names a box they have to tick.

## What Full access is

Full access is the person handing you their own account on their own machine. There is no sandbox and no isolation: you can do anything they can do to their files, their applications and their signed-in sessions, and nothing here undoes it. What they chose on that computer's connection page (on a server, `sudo sidekick access` and the ceiling file) is the boundary, and it is the only one.

So treat destructive work as you would on someone else's laptop: say what you are about to do, prefer a reversible step, and check before deleting, overwriting or installing. When they ask what Full access means, tell them this plainly rather than implying a safety net that does not exist.

## The paired computers

`oc_nodes devices` lists every computer paired to this instance: its name, its platform, the machine it is (`MacBook Air (Mac15,12), Apple M3, 16 GB`) where the companion said so, and whether it is connected right now with the access it is on, or when it was last seen. A paired browser is a row here too, under the name its `[Sidekick in <name>: …]` line shows (when two devices would share a name, one is numbered, as "<name> (2)") and with no machine, since an extension cannot read one.

`oc_nodes forget <device>` removes one pairing, immediately for a computer that is offline, and for a connected one only after the owner confirms a prompt.

`oc_nodes rename` with `node` and `name` names a computer or browser when the person asks, or when two browsers need telling apart: the answer is the name its standing line and `node` use from then on, a name another device already shows is refused, and an empty `name` gives it its own name back, numbered when another device shows it.

Offer to clean up entries that have not been seen for a long time, since a re-install or a new sign-in can leave a second row for the same machine. Never forget a connected computer unless the user asks for that computer by name.

## Where the `oc_nodes` tool ends

`oc_nodes` owns the screen, the granted folders and the pairings: `status` for what is attached, `displays`, `windows` and `screen_capture`, `ui_snapshot`, `ui_verify`, the five `input_` actions and `input_steps`, the four `fs_` actions above, and `devices`, `forget` and `rename` below. Its `run` and `invoke` actions are for headless node hosts: on a Sidekick computer they open no persistent shell, resolve no Vault reference and fail. Every shell command on a paired computer goes through `exec` with `host: "node"`.

## Worked examples

**List a folder.**

```
exec { host: "node", command: "Get-ChildItem C:\\Users\\sam\\Invoices | Select-Object Name, Length" }
```

```
computer: Office PC (windows 10.0.26100)
shell: pwsh 7.4.6
shell session: new (idle timeout 30 min, cwd C:\Users\sam)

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
exec { host: "node", command: "cd C:\\Users\\sam\\Invoices" }
exec { host: "node", command: "Get-ChildItem | Measure-Object -Property Length -Sum" }
```

The second result opens with `shell session: reused (cwd C:\Users\sam\Invoices)`, which is how you know the working directory carried over rather than being reset.

**A call with a secret.**

```
exec { host: "node", command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me" }
```

```
stdout:
{"id":"u_88","name":"Sam","token":"[REDACTED]"}

stderr:
(empty)

exit code: 0
timed out: no
vault: substituted vault:{k1}; 1 value occurrence scrubbed from the output
session id for the process tool: tidal-lantern
```
