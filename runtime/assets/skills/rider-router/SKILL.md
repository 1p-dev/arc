---
name: rider-router
description: "Router for any computer that has Easy Rider installed and paired to this instance, the user's own or another they name: its desktop, screen, files, apps, PC or Mac. Use when they say on my machine, on my computer, on the office PC, on the NAS, my desktop, my screen, run this locally, look at my screen, install Easy Rider, connect my computer. Carries the basics for a computer that is already connected, and names the child skills for the full manual, for setup and for troubleshooting."
tier: core
tags: [easy-rider, rider, desktop, computer, my-machine, my-computer, pc, mac, laptop, screen, local, install, connect, node]
metadata:
  easy:
    emoji: "🖥️"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): One-screen entry for Easy Rider, reached from nano-common-router. Children in skill-data, unsearchable, loaded by name from here.
---

# Easy Rider

Easy Rider is the companion app that pairs a Windows PC or Mac to this instance. A person can pair several, the one they are sitting at and others they name (the office PC, the NAS), each with its own access and its own line in your prompt:

```
[Easy Rider on Frank's PC (Dell XPS 15 9530, Intel Core i7-13700H, 32 GB): Full access, PowerShell 7]
[Easy Rider on host.example.com: Change things: screen, act, files (Documents rw, Projects r)]
```

The name is the computer, and the machine itself follows it when the companion said what it is, which is how you know whether a heavy job belongs there at all. The middle is the access its owner chose, the bracket is what they ticked and which folders they shared, and the last part is the shell. Four accesses: **Off** admits nothing; **Observe only** reads (`screen`, `files` read-only); **Change things** does what is ticked (`screen`, `act`, `shell`, `files`); **Full access** has everything on. Read the line before you plan: a tool not listed is not ticked, and the person is the only one who can change that, on the connection's page in the app.

## Using a connected computer

- **Commands** go through `exec` with `host: "node"` and a plain command string, in the computer's own shell (PowerShell on Windows, the login shell on a Mac). One shell per chat, living on their machine: a `cd` or a variable is still there on the next call, so work in short steps. Vault references (`vault:{id}`) are written straight into the command and come back scrubbed. `node` names the computer, and matters only when more than one is attached.
- **Seeing** is `oc_nodes`: `displays`, `windows`, then `screen_capture` with a display id or part of a window title. You are looking at someone's own desktop, mail and documents included: say what you are looking for first, and describe what answers the question.
- **Acting** is `oc_nodes` too: `ui_snapshot` lists a window's elements with tokens, then `input_click`, `input_type`, `input_key`, `input_scroll` and `input_drag` act on them. A click or a key comes back **delivered, not proven**; `ui_verify` or a fresh snapshot is what proves it, and never a second press.
- **Files** are the `fs_list`, `fs_stat`, `fs_read` and `fs_write` actions on the folders in the line, and a read-only grant is a decision to respect, not to route round through the shell.
- **Their browser** is on that desktop too. For a sign-in, a 2FA prompt or a page they need to see, offer their own browser through the acting tools before a managed browser: it already holds their logins, and nothing is handed over. `browser-login` says when each applies.
- **Full access** is the person's own account with no sandbox. Say what you are about to do, prefer the reversible step, and check before deleting, overwriting or installing.

The `oc_nodes` tool's `run` and `invoke` actions are for headless node hosts and fail on an Easy Rider computer: every shell command goes through `exec`.

## No standing line for the computer they mean

Call `oc_nodes` with `devices` before answering. A computer listed but not connected is installed and paired: ask them to open Easy Rider on it and sign in, and carry on when its line appears. Nothing listed means a first install: `easy-rider-setup`. Someone whose computer is merely asleep, sent to download an installer, ends up reinstalling and still not connected.

A person chatting from Easy Rider is in its side panel at the edge of their screen: every link you give them opens in their browser and every preview opens as a window of its own, and nothing about which window they are in changes what you may do on the computer.

## The detail lives in five skills

| Need | Load |
|---|---|
| Every parameter, the output limits and paging, the Vault rules, what bites per Windows app, the worked examples, managing pairings | `easy-rider-use` |
| Getting the app from **rider.host.example.com**, installing it, signing in, pairing, and choosing the access and its ticks | `easy-rider-setup` |
| A refusal, a computer that will not connect or has gone, a missing OS permission, a stale pairing | `easy-rider-troubleshoot` |
| Where a control is in the app itself: the menu, the Connections and Connection pages, the Access section and its tick boxes, the take control prompt, the setup wizard and the Mac's Permissions card, updates | `ui-rider-app` |
| The side panel and chat windows the app opens, where a Rider person chats with you: the agent chips and picker, the chat list, the pin, Open in browser, where a link or a preview opens | `ui-rider-panel` |

## Related

- A managed browser of Easy's own, for work that runs unattended in a persistent profile, is `playwright` and `browser-login`.
- Commands on this instance, the agent's own machine, are ordinary `exec` with no `host`.
