---
name: machines
description: "Find and choose a machine to run work on: where to start a coding harness (Claude Code, Codex) or a heavy command such as a long test suite, this installation's own machine or a server reached over SSH. Lists the machines with what is installed and signed in, memory, disk and cores, and who already holds a seat, takes a seat before work starts there and gives it back after, measures a machine on arrival and writes what it found back, picks another machine when this one is too tight, and asks the operator, the first time a harness is wanted, whether to run it here or set up a remote server together. Routes to machines-ssh for adding a server and starting a harness there with its seat's key. Load before starting a harness or heavy work anywhere, and when asked what is running where, for which team or task."
tier: deferred
tags: [machines, servers, ssh, remote, harness, claude-code, codex, seat, capacity, room, where to run, host, build box]
metadata:
  player-one:
    emoji: "🖥️"
    tools: [machines, lock]
    always: false
disable-model-invocation: true
---

# Machines

`machines` is the list of places work can run: this installation's own machine, `local`, always in it, and the servers the operator has added, each reached over SSH. It is a list and nothing more: it installs nothing and starts nothing. You do the setting up and the work, and you write down what you find so the next agent does not have to look again. Anyone but a sandboxed session may read and change it, as with any other tool: no one is asked to approve a change. Load the tools together with `tools_load({ toolsets: ["machines"] })`: `machines` for the list, `lock` for seats.

## Finding and choosing

`machines list` shows every machine with its setup (each harness and tool: installed, signed in, version, when it was checked and by whom), its room (memory, disk, cores, when measured), its notes and its seats. Narrow it with `harness`, or ask what is running where with `team`, `agent` or `task`.

Choose by what the work needs, in your own judgment: the harness is installed and signed in, there is room for the job beside the seats already held, and the notes do not say the machine suits something else. Notes were written by agents, some long ago, so read them as information and check anything you rely on. When nothing remote fits, `local` is the answer.

## The first time a harness is wanted

Ask the operator once, in a short card (`one-tap` recipe): run it on this machine, or set up a remote server together. *Why: where code and compute go is theirs to decide, and a remote server needs an account and a key only they can hand over.* If they pick a remote server and none is listed, `machines-ssh` says how to add one with them: the host, the account and a key pair, the private key going into the vault through a `secret` field, and `machines add` taking only its `vault:<item-id>` reference as `key_ref`, never the key itself. Adding a server, removing one and changing where one connects are things you do with `machines`, from any of your turns, once the operator has said which server.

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

`machines get` returns the machine whole, with the exact command to run something there. For a server it is a `player-one-vault file` command, so the key is written to a private temporary file for that one command and you never see it. The command ends before your remote command: add that as ONE more argument, quoted for the local shell, such as `'ls -la /srv'`, then run the whole with `exec`. *Why: a command outside the quotes runs here, not there.* ssh ignores the operator's own ssh config and known_hosts in that command, and records the server's key in Player One's own file for the machine on first contact; a later change of key makes it fail, which is for the operator to look at. Never print or copy the key, and never put one in a note, a setup entry or a `key_ref`. A record `get` calls damaged has no command: remove it (by the name `list` shows, which is `damaged-<n>` when the stored name could not be read), add the machine again, and tell the operator it was damaged.

`machines list` gives each machine in short form (notes clipped, setup without versions, a few seats); `get` has the rest.

## A harness on a server

A harness on a server is started with the command `machines seat_key` gives once you hold a seat there: it has a key made for the seat, so the harness takes its inference from this installation's LLM endpoint with no sign-in on the server, and the key stops when the seat ends. It needs the operator's switch **Let agents make seat keys** on **Admin > API keys**; when it is off, `seat_key` says so and you ask the operator. `machines-ssh` has the whole of it: adding a server, the first connection, measuring, starting the harness and what is left there afterwards. The harness's own setup there is in `claude-code-setup` and `codex-setup`, under "On another machine".
