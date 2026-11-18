---
name: machines-ssh
description: "A server reached over SSH as a machine to run work on: adding one with the operator (the host, the account and a key pair made for it, the private key going into the vault through a secret field and never pasted into chat), the first connection and its host key, measuring memory, disk and cores and writing them and the setup found back with machines update, choosing another machine when it is too tight, and starting a coding harness there pointed at this installation's LLM endpoint with the seat's own key (machines seat_key), which needs the operator's switch Let agents make seat keys on Admin > API keys. Says what is left on the server afterwards. Load from machines before you add a server, connect to one or start a harness on one."
parent: machines
tier: deferred
tags: [machines, ssh, server, remote, harness, seat key, claude-code, codex, host key, known_hosts, room]
metadata:
  player-one:
    emoji: "🔑"
    tools: [machines, lock]
    always: false
disable-model-invocation: true
---

# Servers over SSH

A server in `machines` is reached with one command `machines get` gives you: ssh on Arc's own settings, with the private key handed to it from the vault, so you never see the key. Everything you run there goes through that command or, for a harness, the one `machines seat_key` gives. Run both with `exec`.

## Adding a server with the operator

Ask the operator, in one short message, for the server's address (a host name or IP address, and the port when it is not 22) and the account to use. Suggest an account of its own for Arc's work rather than their personal one: it keeps what agents do there apart, and they can delete it when the work is done.

The key: a key pair made for this (`ssh-keygen -t ed25519`), whose public half goes in that account's `~/.ssh/authorized_keys`. Ask for the private half in a `form` card with a `secret` field (`vault-use`; the long form, since a key is several lines). The card's answer carries only the vault reference. *Why: a key typed into chat stays in the transcript for good.* If one is pasted into chat anyway, do not repeat it: tell the operator to make a new pair and remove that public key from the server.

Then `machines add` with `name` (a short slug), `host`, `port` if not 22, `user`, and `key_ref: "vault:<item-id>"` from the card's answer.

## The first connection

Run something harmless first, with `machines get`'s command and `'uname -a'` as the remote command. The first contact records the server's host key in Arc's own file for this machine (the folder is the command's third quoted argument, the file its fourth); every later connection is checked against it.

- To let the operator confirm it is their server, show them the recorded fingerprint, `ssh-keygen -l -f <that folder>/<that file>`, and ask them to compare it with the one the server shows (`ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub` there).
- `Permission denied (publickey)`: the public key is not in that account's `authorized_keys`, or the key in the vault is a different one. Ask the operator.
- `Host key verification failed` or `REMOTE HOST IDENTIFICATION HAS CHANGED`: stop, and tell the operator. Never remove the recorded key yourself. *Why: it is what tells this server from another one answering at its address.*
- `Connection timed out` or `refused`: the address, the port or a firewall. Ask the operator.

## Measure, write it back, and choose

Commands over ssh do not read the account's `~/.profile` or `~/.bashrc`, so name what you install by its full path or set `PATH` in the command. Measure in one command:

```
'nproc; free -m; df -Pm "$HOME" | tail -1; export PATH="$HOME/.local/node/bin:$PATH"; for t in node npm git python3 claude codex; do command -v $t || echo "$t: missing"; done'
```

Write what you found with `machines update`: `room` (`memoryMb` from the `available` column, `diskFreeMb`, `cores`) and a `setup` entry for each harness and tool you looked for, `installed: false` for one that is missing. A harness on a server signs in to nothing, so record `signedIn: false` for it and say in `notes` that it runs through the endpoint with a seat key.

Too tight is your judgment from the figures and the seats already held. As a guide, a harness with a small project wants about 2 GB of memory free and a few GB of disk beyond its install (about 600 MB for Node, Claude Code and Codex together); a test suite or a build wants more. When it is too tight, give the seat back, say why in the machine's `notes` when it helps the next agent, and choose another machine, or `local`.

## Starting a harness there

1. **Take a seat:** `lock` claim, `kind: "shared"`, resource `machine:<name>`, with `task`, `reason` and the shortest `ttl_minutes` that covers the work. The seat is yours as the harness's starter.
2. **Have the seat's key made:** `machines({ action: "seat_key", name, harness: "<claude | codex | kimi | opencode | pi>" })`. Name the harness: the key is then served from that harness's own list on Admin > Harnesses, and the model must come from a provider with an account in it. It answers with the key's vault reference, when it expires, the endpoint as the server sees it (`$P1_ENDPOINT` and each surface's path) and `connect.command`. A second call for the same seat gives the same key, which serves the harness it was made for; for another harness, give the seat back when the first is done and take it again.
3. **Set the harness up on the server once,** through `machines get`'s command: its setup skill's "On another machine" section (`claude-code-setup`, `codex-setup`). No sign-in: the harness takes its inference from this installation.
4. **Run it** with `exec`: `connect.command` and ONE more argument, your command for the server, quoted for the local shell (a single quote inside it is written `'\''`). On the server it runs with two shell variables, not exported: `P1_SEAT_KEY`, the key, and `P1_ENDPOINT`, this installation reached over the connection. Hand the key to the harness by name inside your command, for example `ANTHROPIC_AUTH_TOKEN="$P1_SEAT_KEY" claude -p ...`. Never put it on a command line, in a file or in a log. Use `background: true` for anything long and read its output with `process`. The harness's reply is the command's output.
5. **When the work ends, give the seat back** (`lock` release). The key stops at once, wherever the harness is.

How it holds together:

- **The endpoint travels over the connection.** The command forwards a loopback port on the server to this installation's seat listener, which serves the model routes to a seat key and nothing else, so the server needs no route here. Each `seat_key` call picks a new port on the server; a `remote port forwarding failed` error means that one is taken there: ask for `seat_key` again.
- **Ending the command ends the harness** within seconds when the connection closes cleanly. After a network break the server may not notice for a long time (sshd's default is to wait for TCP keepalive, about two hours), and the harness can linger there that long, cut off from the endpoint. Giving the seat back still stops its key at once.
- **The key stops** when the seat ends (released, timed out or broken), when you are halted, when the operator turns seat keys off, or a day after it was made, whichever is first.
- **What is left on the server:** the harness's install and its own settings (no key in them), its transcripts, and the working folder. This flow writes the key to no file and no command line there; it is in the harness's memory and environment while it runs. A harness that prints its environment into a transcript could leave it in one, which is why the key is good only for model calls here and only while the seat stands.

### When the switch is off

`seat_key` answers `switch_off` until the operator turns on **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). Only the operator can. Tell them, in their language, something like: "To run Claude Code on runner-host I need a key for my seat there. Please turn on Let agents make seat keys on Admin > API keys: it lets agents make a key that works only while they hold a seat on a machine, and for a day at most." Then wait for their answer, and do not look for another key.

Other refusals carry their next step (`nextAction`): `no_seat` means take the seat first, `seat_waiting` means your claim is queued and you are woken when it is granted, `local_machine` means `local` needs no key (start the harness the way `acp-router` says).
