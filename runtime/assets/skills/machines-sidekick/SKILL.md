---
name: machines-sidekick
description: "Run a coding harness (Claude Code, Codex, Kimi Code, OpenCode) on the operator's own computer, PC, Mac, laptop or Linux server paired through Sidekick, or do heavy work there: choose the computer with enough memory from machines list, add it as a machine, check what the harness needs there and install it with the operator's ok, set a harness agent's machine to that computer, take a seat, start the harness agent with teammate, check one turn, and end it. Load from machines before you start anything on a paired computer."
parent: machines
tier: deferred
tags: [machines, sidekick, paired computer, my computer, my pc, my mac, laptop, desktop, windows, macos, linux, wsl, harness, harness agent, install harness, run harness, test harness, claude-code, codex, kimi, kimi-code, opencode, pi, heavy work, test suite, remote machine]
metadata:
  player-one:
    emoji: "💻"
    tools: [machines, lock, exec, process]
    always: false
disable-model-invocation: true
---

# A harness on a paired computer

A computer the operator paired through Sidekick (their PC, Mac or Linux server) is a machine like any other, reached with `exec` and `host: "node"`. A harness runs there as a **harness agent whose machine is that computer** (`ui-agents`), and from then on its sessions run there. Arc starts the harness's adapter on that computer over Sidekick, through its own ACP client, in the agent's own folder there (`~/.player-one/agents/<agentId>` in the home of the account Sidekick runs as; on Windows `%LOCALAPPDATA%\.player-one\agents\<agentId>`, unless the agent already has its folder in the home), and speaks to it as to one on this installation. A harness on Arc's own provider calls this installation's public endpoint with a key Arc makes for its session, which ends with the session; Claude Code's Player One tools travel inside the connection, so no key that opens Arc's tools is on the computer. *Why: the operator connected their accounts once, here, and a session Arc runs is one it can see, steer and stop.*

`sidekick-use` is the manual for working on a paired computer (the shell, output paging, Linux servers); this skill is the harness on top of it. A server reached over ssh runs a harness the same way once Sidekick runs on it, paired as a computer (`sidekick-setup`).

## 1. Choose the computer

`machines list` shows each paired computer in the list (`kind: "sidekick"`) with `computer`: whether it is `connected`, its `access` and `runsCommands`, its `memoryGb` and `cpu`, and its platform. Paired computers not in the list yet are under `pairedComputersNotListed`; add the one you mean with `machines({ action: "add", kind: "sidekick", name: "<a short slug>", node: "<the name on its Sidekick line>" })`.

- Choose one that is connected and has room for the work (`machines`, Heavy work). A harness needs its connection in **Full access**; only the person sets that, on their computer.
- No computer paired, or none with room: `sidekick-setup` walks them through installing Sidekick on one.
- **A harness runs on Linux or macOS.** Windows is refused for now, since every adapter starts through `cmd.exe` there, which Sidekick never runs a harness through. **On Windows with WSL, use Sidekick's Linux service installed inside WSL**, which pairs as a computer of its own. *Why: through `wsl.exe` a command crosses PowerShell, Windows quoting and Windows environment rules, and stopping it may not reach the Linux process.*
- **The Linux service runs as its own account, `sidekick`** (its line says `as sidekick`), with its own home, and the person's repositories and git credentials are not that account's. The harness runs as that account, so what it needs is installed and signed in there. On a Mac the app runs as the person.

## 2. What the computer needs

Check in that computer's own shell (`command -v node npx kimi pi`) and write what you found with `machines update`. Each harness's setup skill, under "On a paired computer", says what it needs there:

- **Claude Code and OpenCode** come through `npx`, so Node 18 or later with `npx` on the PATH is all; Claude Code with `folder` reach also needs bubblewrap on Linux (`command -v bwrap`).
- **Codex** comes through `npx` too, and **Kimi Code** is installed there. Arc writes the settings Codex and Kimi Code read Arc's endpoint from into its own folder on that computer (`~/.player-one/harnesses`) before each start; the person never signs the harness in there.
- **Reach:** with `folder` reach a harness runs in its own sandbox there, which Claude Code and Codex have; Kimi Code and OpenCode run there only with `computer` reach, the operator's yes, which runs a harness without a sandbox.
- **This installation needs a public address,** since the harness calls its models there.

Installing changes the person's computer, so ask before you install, in a line naming what and where, and use the official installer from the harness's setup skill. An installer that adds itself to PATH does so for new shells only. Look too for a provider or login the harness already has there and tell the person, so nobody is surprised by what it bills.

## 3. The harness agent

Ask the operator, in a line, which harness agent should run on that computer, or make one with that computer as its machine and the reach it needs (`acp-router`); you set the machine by confirming your own call. `oc_agents_list` then shows the computer as the agent's `harness.machine`.

## 4. Start it, and check one turn first

1. Take a seat: `lock` claim, `kind: "shared"`, resource `machine:<name>`, with `task`, `reason` and the shortest `ttl_minutes` that covers the work (`machines`, Seats).
2. Start the agent with `teammate` start, naming it by `agentId` and leaving `folder` out: a session there starts in its own folder on that computer, and from there it goes where the work is.
3. Before real work, one turn: a message such as "Reply with the single word pong". It proves the computer, the adapter, the account and the model at once.

Each refusal is a sentence that says what to change: the computer is not connected (ask the person to open Sidekick), its Sidekick is too old for harnesses (ask them to update it), it is not in Full access, it runs Windows, the agent has `folder` reach and the harness has no sandbox there, its Sidekick cannot carry Arc's MCP for a harness other than Claude Code (ask them to update it), or this installation has no public address. An answer that no account can serve means the harness's list on Admin > Harnesses has no account for its model's provider (OpenCode's list starts empty), or the account pool that pays has none: the main agent adds one to the list with `harness_pools`, the operator to the pool on Accounts & Pools.

## 5. End it

When the work is done, close its session, or stop it when you are told to (`acp-router`); its key files leave the computer when the session ends, and a stop ends what it runs there. Give the seat back (`lock` release), and write what you found back with `machines update`. A dropped Sidekick connection takes its key files off the computer too.

## Heavy work without a harness

A full suite, a build or a browser run on a paired computer goes through `exec` with `host: "node"` as `sidekick-use` says, in the background with a timeout, under a seat of its own. **Close a one-shot command's stdin** (`</dev/null`): an exec there has no terminal, and a command left waiting on stdin never exits until the timeout ends it.

## Do not

- **Start a harness there yourself with `exec`:** it would need a login or key of its own on that computer, and no session Arc can see, steer or stop. A harness there is a harness agent.
- **Copy a provider key onto the computer** (an OpenAI, Anthropic, Moonshot or OpenRouter key from the Vault), or sign a harness in there, unless the person asks for exactly that.
- **Install on someone's computer without their ok,** or run heavy work on this instance instead (`machines`, Heavy work).
