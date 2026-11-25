---
name: sidekick-router
description: "Router for the operator's own PC or Mac, their own Linux server, or their own browser tab, paired through Sidekick: run a command on their machine or server, see or screenshot their screen, click and type in their apps, read or write their files, act on the page they have open; plus installing, pairing and removing Sidekick on a PC, a Mac or a Linux server, or its browser extension, a computer or server that will not connect, and where things are in the Sidekick app. Maps 'on my machine', 'my screen', 'my server', 'on the server', 'on web-01', 'this page' to sidekick-use, sidekick-setup, sidekick-troubleshoot or the ui-sidekick-* skills, and installing, running or testing a coding harness on one of those computers to machines-sidekick. Operator's own chats only; the instance's managed browser is `playwright`."
tier: core
tags: [sidekick, desktop, computer, my-machine, my-computer, pc, mac, laptop, screen, local, server, my-server, linux, headless, ssh, systemd, root, sudo, install, connect, node, nas, office-pc, locally, apps, files, side-panel, setup, troubleshooting, manual, browser, extension, my-browser, this-page, tab, chrome, brave, edge]
metadata:
  player-one:
    emoji: "🖥️"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): One-screen entry for Sidekick, reached from common-router. Children in skill-data, unsearchable, loaded by name from here.
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# Sidekick

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

Sidekick is the companion app that pairs a Windows PC or Mac to this instance, and the service that pairs a Linux server. A person can pair several, the one they are sitting at and others they name (the office PC, the NAS), each with its own access and its own line in this chat, a system message written when the chat starts and again whenever that computer connects, disconnects or changes access. The newest line for a computer is how it is now:

```
[Sidekick on Office PC (Dell XPS 15 9530, Intel Core i7-13700H, 32 GB): Full access, PowerShell 7]
[Sidekick on STUDIO-PC: Change things: screen, act, files (Documents rw, Projects r)]
[Sidekick on web-01: Full access, bash, as sidekick, sudo without a password]
[Sidekick in <name>: Change things: page, act]
```

The name is the computer (`oc_nodes` `rename` changes it when the person asks), and the machine itself follows it when the companion said what it is, which is how you know whether a heavy job belongs there at all. The middle is the access its owner chose, the bracket is what they ticked and which folders they shared, and then comes the shell. A Linux server adds the account its commands run as and what sudo that account has without a password: every command, some, or none. A server has no screen, so it offers the shell and Files and nothing else, whatever its access says, and it has no ticks: Change things is the shell and Files. What is different there is in `sidekick-use`. Four accesses: **Off** admits nothing; **Observe only** reads (`screen`, `files` read-only); **Change things** does what is ticked (`screen`, `act`, `shell`, `files`); **Full access** has everything on. Read the line before you plan, as a summary written when something changed rather than a live reading. Before you tell the person something is not allowed, check it now: `oc_nodes` with `devices` lists every connection, browsers included, with its access as it stands, and the call itself answers too, since a refusal names the entry or the tick that is missing. Only the person can change their access: on the connection's page in the app, or for a server by root running `sudo sidekick access <off|observe|change|full>` on it.

A line that reads **in** rather than **on** is the browser the person is using, paired by the Sidekick extension rather than by the app. Three accesses there, not four, since a browser has no shell and no files, and three ticks: `page` (see the page), `act` (click, type, keys, navigate, which implies seeing) and `tabs` (open a tab, close one, bring one to the front), the last of which is off unless the person ticked it. It answers the `oc_browser` tool and nothing else (not `browser`, which is not a registered name: a call by it fails), so `exec` and `oc_nodes` are for computers only. **Name the browser on every `oc_browser` call**: `node` with the name on its `[Sidekick in <name>: …]` line, which is never shared by two browsers. Take it from that line or `oc_nodes devices` only, never from the extension's version line or a sender label, and when a name is refused as not connected, run `oc_nodes devices` before you tell the person anything is broken. A call that names none is refused with every browser you can name, so it never lands in a browser you did not choose. Then a paired computer's acting tools, then a managed browser of Arc's own. What is different in a browser is in `sidekick-use`, and reading it first saves turns.

These machines are the operator's, so they answer the operator's own chats and the helpers those start. In a chat somebody outside this instance started, in a sandboxed agent, for a channel sender or a phone caller who is not the operator, and for work any of those passed on (a teammate message, a helper chat, a coding-harness session, a job they created), `exec` on a node, `oc_nodes` and `oc_browser` on their browser answer with a refusal: do the work on this instance instead, and pass on the refusal's advice when the person may be the operator.

## Using a connected computer

- **Commands** go through `exec` with `host: "node"` and a plain command string, in the computer's own shell (PowerShell on Windows, the login shell on a Mac, bash on a Linux server). On Windows, load `windows-powershell` before the first command. One shell per chat, living on their machine: a `cd` or a variable is still there on the next call, so work in short steps. Something long, or two things at once, is `background: true` on each: its exit comes back to this chat as an "Exec completed" event, where a program you launch yourself (`Start-Process`, `&`) reports nothing (`sidekick-use`, Long output). Vault references (`vault:{id}`) are written straight into the command and come back scrubbed. `node` names the computer, and matters only when more than one is attached.
- **Seeing** is `oc_nodes`: `displays`, `windows`, then `screen_capture` with a display id or part of a window title. You are looking at someone's own desktop, mail and documents included: say what you are looking for first, and describe what answers the question. Every picture crosses their connection, so pick its size by the job (`sidekick-use`, Seeing the screen): none (`ui_verify`) to check something happened, the default JPEG to find where to act and then its `capture` id to act there, a `region` to read small text, a full-size PNG only to show them.
- **Acting** is `oc_nodes` too: `ui_snapshot` lists a window's elements with tokens, then `input_click`, `input_type`, `input_key`, `input_scroll` and `input_drag` act on them. A click or a key comes back **delivered, not proven**; `ui_verify` or a fresh snapshot is what proves it, and never a second press.
- **Files** are the `fs_list`, `fs_stat`, `fs_read` and `fs_write` actions on the folders in the line, and a read-only grant is a decision to respect, not to route round through the shell.
- **Their browser** is on that desktop too. For a sign-in, a 2FA prompt or a page they need to see, offer their own browser before a managed browser: it already holds their logins, and nothing is handed over. The extension's own line is the better route where there is one, and the acting tools are the answer otherwise, for Safari and Firefox, and for the browser's own chrome and the native dialogs a page opens. `browser-login` says when each applies. With no extension paired, recommend installing it; the other ways into their browser, and why the browser makes them hard, are in `sidekick-use`, When only the computer is paired.
- **Full access** is the person's own account with no sandbox. Say what you are about to do, prefer the reversible step, and check before deleting, overwriting or installing.

The `oc_nodes` tool's `run` and `invoke` actions are for headless node hosts and fail on a Sidekick computer: every shell command goes through `exec`.

## No standing line for the computer they mean

Call `oc_nodes` with `devices` before answering. A computer listed but not connected is installed and paired: ask them to open Sidekick on it and sign in, and carry on when its line appears. Nothing listed means a first install: `sidekick-setup`. Someone whose computer is merely asleep, sent to download an installer, ends up reinstalling and still not connected. A Linux server needs no one to open anything: its service reconnects by itself after a reboot or a restart of this instance, so one listed but disconnected is switched off, offline or stopped, and one forgotten or removed on the Devices page drops off the list; `sidekick-troubleshoot` has each.

A person chatting from the Sidekick app is in its side panel at the edge of their screen: every link you give them opens in their browser and every preview opens as a window of its own, and nothing about which window they are in changes what you may do on the computer.

## The detail lives in seven skills

| Need | Load |
|---|---|
| Every parameter, the output limits and paging, the Vault rules, what bites per Windows app, the worked examples, managing pairings, what is different on a Linux server (sudo, no terminal, restarts, upgrades, refusals), and everything that is different in a person's own browser | `sidekick-use` |
| Getting the app from **https://1p.dev/downloads/**, installing it, installing the browser extension, signing in, pairing, and choosing the access and its ticks; a Linux server's package, `sidekick login` and removal | `sidekick-setup` |
| A refusal, a computer that will not connect or has gone, a missing OS permission, a stale pairing, an instance too old to sign a browser in, a snapshot that came back blank; on a Linux server a stopped service, a forgotten or removed sign-in, a pause, the ceiling, sudo, a refused code | `sidekick-troubleshoot` |
| Where a control is in the app itself: the menu, the Connections and Connection pages, the Access section and its tick boxes, the take control prompt, the setup wizard and the Mac's Permissions card, updates | `ui-sidekick-app` |
| The side panel and chat windows the app opens, where a Sidekick person chats with you: the agent chips and picker, the chat list, the pin, Open in browser, where a link or a preview opens | `ui-sidekick-panel` |
| The EXTENSION's own panel in their browser, which is a different surface: the strip, the Connection view, the three accesses and their ticks, naming this browser, the sites Arc never sees, the prompt that asks before a page is used, Stop and Pause | `ui-sidekick-browser-panel` |
| Not recommended: their own Chrome or Brave driven from the computer's shell over the browser's remote debugging, when they will not install the extension | `sidekick-browser-debugging` |

## Related

- **A coding harness on one of these computers** (install, run or test Claude Code, Codex, Kimi Code or OpenCode there), and heavy work such as a full test suite or a build: `machines-sidekick`. The harness runs there as a harness agent whose machine the operator set to that computer, never as a command you start with `exec`.
- A managed browser of Arc's own, for work that runs unattended in a persistent profile, is `playwright` and `browser-login`.
- Commands on this instance, the agent's own machine, are ordinary `exec` with no `host`.
- A port on a paired computer that this instance or anyone else must reach over the network (a local model, SSH, a dev server) is `cloudflare-quick-tunnel`.
