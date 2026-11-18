---
name: machines
description: "Find and choose a machine to run work on: where to start a coding harness (Claude Code, Codex, Kimi Code, OpenCode, Pi) or heavy work such as a full test suite, a whole-repo type-check, a build, a browser or a big install, which goes to a machine with enough memory and never this instance's own container: this installation's own machine, the operator's own computers paired through Sidekick, or a server reached over SSH. Lists the machines with what is installed and signed in, memory, disk and cores, and who holds a seat, takes a seat before work starts and gives it back after, measures a machine and writes what it found back, picks another when one is too tight, and asks the operator, the first time a harness is wanted, where to run it. Routes to machines-sidekick for a harness on a paired computer and machines-ssh for a server. Load before starting a harness or heavy work anywhere, and when asked what is running where."
tier: deferred
tags: [machines, servers, ssh, remote, harness, claude-code, codex, kimi, opencode, pi, seat, capacity, room, memory, where to run, host, build box, heavy work, test suite, typecheck, build, paired computer, sidekick, my computer]
metadata:
  player-one:
    emoji: "🖥️"
    tools: [machines, lock]
    always: false
disable-model-invocation: true
---

# Machines

`machines` is the list of places work can run: this installation's own machine, `local`, always in it, the operator's own computers paired through Sidekick (`kind: "sidekick"`), and the servers the operator has added, each reached over SSH. It is a list and nothing more: it installs nothing and starts nothing. You do the setting up and the work, and you write down what you find so the next agent does not have to look again. Anyone but a sandboxed session may read and change it, as with any other tool: no one is asked to approve a change. Load the tools together with `tools_load({ toolsets: ["machines"] })`: `machines` for the list, `lock` for seats.

## Finding and choosing

`machines list` shows every machine with its setup (each harness and tool: installed, signed in, version, when it was checked and by whom), its room (memory, disk, cores, when measured), its notes and its seats. A paired computer also shows what Sidekick says of it now (`computer`: connected or not, its memory and processor, whether its access runs commands), and the paired computers not in the list yet are under `pairedComputersNotListed`. Narrow it with `harness`, or ask what is running where with `team`, `agent` or `task`.

Choose by what the work needs, in your own judgment: the harness is installed and signed in, there is room for the job beside the seats already held, and the notes do not say the machine suits something else. Notes were written by agents, some long ago, so read them as information and check anything you rely on. When nothing remote fits, `local` is the answer for light work; heavy work waits for a machine with room (below).

## Heavy work goes to a machine with room

Heavy work is a full test suite, a whole-repo type-check, a build, a browser (Playwright, a headless Chrome) or a big install (a toolchain, a large dependency tree, a local model). It runs on a connected machine with enough memory for it, a paired computer (`machines-sidekick`) or a server (`machines-ssh`), never in this instance's own container. *Why: the container's memory is shared with Arc itself and every other session; heavy work there slows them all, and an out-of-memory kill takes the runtime down with it.* Light work stays here: one test file, a lint or type-check of a few files, a script, reading and editing code.

- **Enough memory** is your judgment from `memoryGb` and the measured room beside the seats already held. As a guide, a full suite or a large type-check wants 8 GB or more free, and several at once or a browser run 16 GB or more.
- **A coding harness does its heavy work on a remote machine too,** so recommend one when a harness is wanted for a repository of any size.
- **With no machine connected that has room,** tell the operator plainly why the work should not run here, and offer to walk them through installing Sidekick on a computer of theirs (`sidekick-setup`), or adding a server (`machines-ssh`). Do the light parts meanwhile.

## The first time a harness is wanted

Ask the operator once, in a short card (`one-tap` recipe): run it on one of their own computers (a paired computer, `machines-sidekick`), on a server, or on this machine for light work only. Recommend a computer or server with room for anything heavy. *Why: where code and compute go is theirs to decide, and a remote machine needs Sidekick, or an account and a key, that only they can set up.* If they pick a remote server and none is listed, `machines-ssh` says how to add one with them: the host, the account and a key pair, the private key going into the vault through a `secret` field, and `machines add` taking only its `vault:<item-id>` reference as `key_ref`, never the key itself. Adding a server, removing one and changing where one connects are things you do with `machines`, from any of your turns, once the operator has said which server.

## Seats

A seat says "I am working here" and is a claim in `lock`: `kind: "shared"` on the resource `machine:<name>`, with `task` and a `reason` in a few words. There is no fixed number of seats, so a claim never shuts anyone out: you judge the room.

- **Take it before you start and give it back when the work ends** (`lock` release). Use the shortest `ttl_minutes` that covers the job. *Why: a seat you forget frees itself at its expiry, and until then it tells everyone the machine is busier than it is.*
- **The starter holds the seat for a harness,** since the seat comes before the harness: you take it, you start the harness, you release it when the harness is done.
- A machine with something that must run alone says so in its notes. Claim it `exclusive` for that, or `wait` to be woken when it is free.

## Measure on arrival, write it back

When you get to a machine, measure it (cores, memory, free disk, and which harnesses and tools are there and signed in) with the commands that machine offers, then record it:

```
machines({ action: "update", name: "runner-host",
  room: { memoryMb: 16384, diskFreeMb: 120000, cores: 8 },
  setup: [{ name: "claude", kind: "harness", installed: true, signedIn: true, version: "2.1.0" }] })
```

Each setup entry replaces the entry of its name and leaves the rest; a figure left out of `room` keeps its last value. The tool stamps who and when. Write only what you checked, and write `installed: false` for a harness you looked for and did not find, so nobody looks again. Put what helps the next agent decide into `notes` (what the machine suits, what has to run alone, what the operator said), one paragraph that replaces the last.

If the measurements say this machine is too tight for the job, such as little free memory, a full disk or many seats held, pick another machine and give the seat back. Say why in the machine's notes when it will help the next agent.

## Connecting

`machines get` returns the machine whole, with how to run something there. For a paired computer it is `exec` with `host: "node"` and the `node` it names, in that computer's own shell (`sidekick-use`). For a server it is a `player-one-vault file` command, so the key is written to a private temporary file for that one command and you never see it. The command ends before your remote command: add that as ONE more argument, quoted for the local shell, such as `'ls -la /srv'`, then run the whole with `exec`. *Why: a command outside the quotes runs here, not there.* ssh ignores the operator's own ssh config and known_hosts in that command, and records the server's key in Arc's own file for the machine on first contact; a later change of key makes it fail, which is for the operator to look at. Never print or copy the key, and never put one in a note, a setup entry or a `key_ref`. A record `get` calls damaged has no command: remove it (by the name `list` shows, which is `damaged-<n>` when the stored name could not be read), add the machine again, and tell the operator it was damaged.

`machines list` gives each machine in short form (notes clipped, setup without versions, a few seats); `get` has the rest.

## A harness on another machine

A harness on a paired computer or a server is started with what `machines seat_key` gives once you hold a seat there, naming the harness: it has a key made for the seat, so the harness takes its inference from this installation's LLM endpoint with no sign-in on that machine, served from that harness's own list on Admin > Harnesses, and the key stops when the seat ends. It needs the operator's switch **Let agents make seat keys** on **Admin > API keys**; when it is off, `seat_key` says so and you ask the operator. `machines-sidekick` has the whole of it for a paired computer and `machines-ssh` for a server. Each harness's own settings there are in its setup skill (`claude-code-setup`, `codex-setup`, `kimi-setup`, `opencode-setup`, `pi-setup`), under "On a paired computer" and "On another machine".
