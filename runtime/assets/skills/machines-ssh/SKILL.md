---
name: machines-ssh
description: "A server reached over SSH as a machine to run work on: adding one with the operator (the host, the account and a key pair made for it, the private key going into the vault through a secret field and never pasted into chat), the first connection and its host key, measuring memory, disk and cores and writing them and the setup found back with machines update, choosing another machine when it is too tight, and running work there with a seat; a coding harness runs on a server once Sidekick runs there, paired as a computer. Load from machines before you add a server or connect to one."
parent: machines
tier: deferred
tags: [machines, ssh, server, remote, harness, seat, host key, known_hosts, room, heavy work]
metadata:
  player-one:
    emoji: "🔑"
    tools: [machines, lock]
    always: false
disable-model-invocation: true
---

# Servers over SSH

A server in `machines` is reached with one command `machines get` gives you: ssh on Arc's own settings, with the private key handed to it from the vault, so you never see the key. Everything you run there goes through that command, run with `exec`.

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

Write what you found with `machines update`: `room` (`memoryMb` from the `available` column, `diskFreeMb`, `cores`) and a `setup` entry for each harness and tool you looked for, `installed: false` for one that is missing. 
Too tight is your judgment from the figures and the seats already held. As a guide, a test suite or a build wants several GB of memory free and a few GB of disk. When it is too tight, give the seat back, say why in the machine's `notes` when it helps the next agent, and choose another machine, or `local`.

## Running work there

Take a seat first (`lock` claim, `kind: "shared"`, resource `machine:<name>`, with `task`, `reason` and the shortest `ttl_minutes` that covers the work), then run `machines get`'s command with ONE more argument, your command for the server, quoted for the local shell (a single quote inside it is written `'\''`). Use `background: true` for anything long and read its output with `process`. Give the seat back when the work ends (`lock` release).

## A harness on a server

A coding harness runs on a server only as a harness agent, through Sidekick: install Sidekick's Linux service there (`sidekick-setup`), so that it pairs as a computer, and go on as `machines-sidekick` says. *Why: Arc then starts the harness itself, on this installation's accounts, as a session it can see, steer and stop, with no key that opens Arc's tools on the server.* The server stays in the list over ssh for other work.
