# Machines

Machines is the list of places work can run: the installation's own machine and, in this first version, servers reached over SSH. Agents read it to find somewhere to run a coding harness or a heavy command, and they do the setting up and the work themselves, guided by a skill. The registry installs nothing, starts nothing and manages nothing. The design is in [private-repo/1p/plans/machines/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/machines/PLAN.md). This page covers phase 1 (the table, the record, the rules at its boundary, the `machines` tool and the skill) and the part of phase 2 that starts a harness on a server: the seat's key and the command that carries it there ([A harness on a server](#a-harness-on-a-server)). Paired computers and the Machines page come later.

## The table

One table, `machines`, in `1p.db` at schema version 63, created by `ensureMachinesSchema` in `runtime/src/player-one-db/machines-schema.ts` and chained after locks (62) in `migratePlayerOneDb`. The version is a named constant, `MACHINES_SCHEMA_VERSION = LOCKS_SCHEMA_VERSION + 1`, never a literal, so the next table chains after it. `runtime/src/machines/store.ts` is the only module that reads or writes the table, and `runtime/src/machines/store.one-owner.test.ts` holds the tree to that.

| Column | Holds |
|---|---|
| `name` | the key: a lower-case slug of at most 32 characters. Its seat resource is `machine:<name>` |
| `kind` | `local` or `ssh`, and nothing else in this version |
| `host`, `port`, `user`, `key_ref` | an ssh server's address and the vault reference of its private key. All four for `ssh`, none for `local` |
| `setup_json` | what was found installed: a list of harnesses and tools |
| `room_json` | memory, disk and cores as last measured, or null |
| `notes` | a bounded paragraph |
| `created_by`, `created_at`, `updated_by`, `updated_at` | who made and last changed the row, and when |

The schema's CHECKs are the invariants no later image relaxes, and they hold each field an ssh client is handed to the character set the boundary admits: a name of lower-case letters, digits and hyphens; a host of lower-case letters, digits, dots, colons and hyphens that does not begin with a dash or a dot and has no empty label; a user of letters, digits, underscore, dot and hyphen that begins with a letter or underscore; a key reference of `vault:` and an id of letters, digits, underscore and hyphen; a port from 1 to 65535; valid JSON; the all-or-none rule for the four address columns; and the one row named `local` being the local machine, with no server allowed that name; and no name that begins `damaged-` and a digit, which is how an unreadable record is called. A CHECK can say a host is plain, not that it is a valid name, so the boundary's readers check the rest and the store reads every row back through them (below). The length limits of the free fields are not CHECKs, because SQLite can only change a CHECK by rebuilding the table.

## The installation's own machine

`local` is always in the list. It is a constant in the code (`defaultLocalMachine` in `types.ts`), not a seeded row, and the store merges it into every answer. A row is stored only when an agent first records what it found on it, with `machines update`. The reasons: the list is complete on a database nobody has written to, after a restore and after a raw delete, with no migration seed to run or to go missing; and its record describes one host, so the backup census leaves it out (`MACHINES_CARRIED`, `kind <> 'local'`) and a restore never writes the source host's figures over the target's. A row named `local` that does not read as the local machine is ignored for the constant. `local` cannot be removed, added or given an address.

## A machine's record

- **Setup:** one entry for each harness or tool: `name`, `kind` (`harness` or `tool`), `installed`, `signedIn` when it applies, a `version` when known, and `checkedAt` and `checkedBy`. An update merges its entries in by name and leaves the rest. At most 40 entries.
- **Room:** `memoryMb`, `diskFreeMb` and `cores`, with `measuredAt` and `measuredBy`. An update merges the figures it carries over the last measurement and restamps it.
- **Notes:** one paragraph of at most 1,000 characters. Line breaks fold into spaces. An update replaces them, and an empty string clears them.
- **Who and when:** the tool stamps `checkedBy`, `measuredBy`, `createdBy` and `updatedBy` with the calling session's agent id and the time. A caller cannot name them: a setup entry or a room with a stamp of its own is refused.
- **The limit:** the list holds at most 50 servers, not counting the local machine. The count is taken inside the write lock, so two adds racing for the last place leave one winner, and the other gets `machines_full`, which says to remove a server that is no longer used.

## Seats

A seat is not stored here. It is a claim in the [lock pool](https://github.com/example-org/private-repo/blob/main/1p/plans/arc/sections/06-approvals-secrets-and-locks.md#locks): `kind: "shared"` on the resource `machine:<name>`, with no `seats` limit, so no claim shuts anyone out and each agent judges the room from the figures, the notes and who is already there. `machines list` and `get` read the pool with the locks module's own read function (`listActiveLockRows`, one read for the whole list) and show, for each held claim, the session's key and label, its agent, team, task, reason and expiry. A session's label can run to hundreds of characters with line breaks, so it is clipped to 64 characters and read as one line of text somebody else wrote; one with a control or invisible character shows no label. A claim past its expiry that the sweeper has not yet ended is not shown, and claims waiting for the machine are counted as `queued`. The tool makes no claim and ends none. A seat can have a key made for it, so that a harness on the machine takes its inference from this installation ([Seat keys](../runtime/auth.md#seat-keys)), through the tool's `seat_key` action ([below](#a-harness-on-a-server)).

## The tool

`machines` is in the active-agent group (`TOOLS_ANY_ACTIVE`): loadable by every active agent, never force-loaded or hinted, and in the `machines` toolset beside `lock`.

| Action | What it does |
|---|---|
| `list` | Every machine, this one first, in a short form, each with its seats. Filters: `team`, `agent`, `task` (all matched against one held seat, the task by substring) and `harness` (installed in the setup). A seat filter keeps the machines that have a matching seat and shows all of their seats |
| `get` | One machine, whole, with its key reference, every seat, the seat resource, and how to reach it |
| `add` | A server: `name`, `host`, `user`, `key_ref`, optional `port` (22), and optionally its first `setup`, `room` and `notes` |
| `update` | Setup, room and notes, and a server's `host`, `port`, `user` or `key_ref`, a part at a time |
| `remove` | A server. It says how many seats were held, which time out on their own |
| `seat_key` | For a server on which this session holds a seat: has the seat's key made, and gives its vault reference, its expiry, the endpoint as the server sees it and the command that starts a harness there with it ([below](#a-harness-on-a-server)) |

**The short form.** A list answer stays bounded however many machines there are. For each machine it gives the address without the key reference, the setup as the name, kind, installed and signed-in of each entry (no versions, no who and when), the room's figures and when they were measured, the notes clipped to 160 characters with a line saying they were clipped and that `get` has the rest, and at most 10 seats with a count of the rest. `get` has the whole record. A server whose record is damaged is listed and marked, as below.

### How to reach a machine

For a server, `get` returns one command, which ends before the remote command:

```
player-one-vault file KEY_FILE='vault:{<item-id>}' -- sh -c '<the script>' sh '<port>' '<user>@<host>' '<known_hosts folder>' '<machine name>'
```

The agent adds its own remote command as one more argument, quoted for the local shell, for example `'ls -la /srv'`, and runs the whole with `exec`. The vault launcher writes the private key to an owner-only temporary file for that one command and removes it after, so the agent never sees it ([vault](vault.md)).

Nothing stored is written into the script. The script is a constant with no quotes in it (`SSH_SCRIPT` in `runtime/src/machines/connect.ts`), and the port, the destination, the known_hosts folder and the machine's file in it reach it as arguments, each shell-quoted, so a value could not break out of its word even if it came from a row that never passed the boundary. The remote command is the last argument and is handed to ssh whole, and the test runs the example the note gives through a stand-in ssh to show it arrives on the far side as one argument and does not run here.

ssh is held to Player One's own settings, so the operator's `~/.ssh/config` and `known_hosts` neither widen nor redirect a connection:

- `-F none` ignores every config file: no `Host *` stanza, alias, `ProxyCommand`, `ProxyJump`, `ControlMaster`, `LocalCommand`, `Match exec` or extra `IdentityFile` applies.
- `ForwardAgent=no`, `ClearAllForwardings=yes`, `PermitLocalCommand=no` and `ControlPath=none` switch off agent forwarding, every other forwarding, a local command and a shared control socket.
- `BatchMode=yes` makes a login that would prompt fail instead of hang, and `IdentitiesOnly=yes` offers only the key file.
- Host keys are kept in one `known_hosts` file for each machine, `<state dir>/machines/known_hosts/<name>`, resolved the way every tenant path is (`runtime/src/machines/known-hosts.ts`, over `canon/paths.ts`), never `~/.ssh/known_hosts`; the system-wide file is ignored (`GlobalKnownHostsFile=/dev/null`). The state directory's path is never inside an ssh option, because ssh splits `UserKnownHostsFile` on whitespace and expands `%` and `~` in it, and a state folder such as `/data/my state` or `C:\Users\John Smith` would then name other files than the one meant. The script enters the folder and gives ssh `UserKnownHostsFile=./<name>`, where the name is a validated slug. Before ssh runs it makes the folder, makes it owner-only every time (the `umask` covers only a folder it creates), enters it and creates the file if it is missing; if any of that fails the script ends and ssh is not started, because with `accept-new` a known_hosts file ssh cannot write means every key is accepted without a trace. `StrictHostKeyChecking=accept-new` records a server's key on first contact and refuses a changed one afterwards. The backup carries these files with the table.
- `--` ends ssh's options before the destination, whatever it holds.

Pinning a fingerprint the operator has confirmed, so that even the first contact is checked, is phase 2.

For `local`, `get` says to run commands here and names `acp-router` for starting a harness.

### Who may call it

Anyone but a sandboxed session may read and change the list. There is no owner gate, no operator-only action and no prompt, as with other tools: adding, removing and re-pointing a server, and removing a damaged record by its handle, are open to every turn, whoever started it, a channel contact, a hook, a cron run or an app on the API included.

Two rulings of Frank's, both of 2026-11-12, decide this. The first: warnings are kept few, so that people still read them. The second: the machines tool does not gate on the owner flag. The only operator-only switch in this work is the seat-key one on the API keys page, which belongs to another lane.

The one rule is of who the session is, not who is speaking, and it is the one `lock` has for a sandboxed session. The tool refuses every action, with `sandbox_forbidden`, to a sandboxed session, the passthrough agent, an agent-to-agent chat, and a turn a remote peer started (the operator's own harness acting for them over MCP, which carries the owner flag, is not a peer). Sandboxed agents do not hold the tool at all, so this is a second line.

What keeps the list safe is not who asks but what is stored and how it is used, and none of it asks anyone anything: every value is checked at the boundary, every row is read back through those checks on the way out, and the command `get` returns quotes what it holds and runs ssh on Player One's own settings. These are described below.

A change is logged as `evt=machine-changed` with the machine's name, kind, which parts changed and the caller, never the host, user, key reference or notes. A refusal is logged as `evt=machines-refused` with the reason.

## Hostile input

Every agent that reads a record trusts it for where to connect, so what is stored is validated once, at the boundary (`runtime/src/machines/validate.ts`), and every row is read back through the same readers on the way out (`runtime/src/machines/row.ts`).

- **Host:** a host name of letters, digits and hyphens in dot-separated labels, a dotted IPv4 address, or an IPv6 address. IPv6 is accepted with or without brackets and stored without. An internationalised name is stored as its punycode form. Each label is checked for plain characters before it is converted, because the converter reads its input as the host of a URL and stops at a `/`, `?` or `#`. Refused: a leading dash (an ssh option such as `-oProxyCommand=...`), a `user@` prefix, a port, a scheme or a path, any space, control or invisible character (a leading byte-order mark included), shell metacharacters, an IPv6 zone id, an empty label, and a last label that a resolver would read as a number (`127.1`, `0x7f.1`).
- **User:** an account name beginning with a letter or underscore, then letters, digits, underscore, dot and hyphen, at most 64 characters. No `@`, no leading dash.
- **Port:** a whole number from 1 to 65535.
- **Key reference:** `vault:<item-id>`, with the braced form `vault:{<item-id>}` read as the same. A key pasted by mistake is refused and never echoed back.
- **Name:** ASCII letters, digits and hyphens, folded to lower case, so `Box` and `box` are one machine. The characters are checked before the fold because lower-casing turns the Kelvin sign into an ASCII letter. `local` is reserved, and so is any name that begins `damaged-` and a digit (below).
- **Objects an agent sends** (a setup entry, a room) are read field by field and an unknown key is refused, `__proto__` and `constructor` included. The tool's schema refuses an undeclared key before the tool runs.
- **Free text** goes through the one reader for text somebody else wrote (`readA2aPeerText`): bounded in code points, no control, bidirectional or invisible character.

### A row is not trusted on read

A row can reach the table without passing the boundary: a backup restored from elsewhere, a file edited by hand, a CHECK bypassed. The store reads each row back through `readMachineName`, `readHost`, `readUser`, `readPort` and `readKeyRef`, and each must come out unchanged. One that does not is a damaged record: it has no address, `get` says it is damaged and gives no command, `list` marks it `kind: "damaged"`, and nothing it stored of its address reaches the answer, since its words are fixed. A damaged record keeps its own name when that is a valid, unreserved one. When the stored name fails the slug check, or is of the reserved form, the record is shown under a handle, `damaged-<rowid>`, which `get` and `remove` accept: the row could not otherwise be named, and `remove` only takes names that pass the check. A handle is unique because a row number is, and no machine can be given a name that begins `damaged-` and a digit (the validator and the table's CHECK both refuse it), so two rows never share a displayed name and a machine is never mistaken for a handle. A handle resolves only to a record that is damaged and shown under exactly that handle. A damaged record cannot be updated; it is removed, by name or handle, by any turn, and the machine added again. The free fields are read back the same way: a setup entry, version, note or figure that does not read is left out, and the setup list is held to its cap. Rows are also quoted in the command (above), so a damaged row would build nothing and a value that slipped through still could not break out.

The tests that pin these are `validate.hostile.test.ts`, `row.test.ts` (rows that never passed the boundary, including a key reference of `vault:a}' ;evil;'`), `service.test.ts` (the same rows inserted past the store with the CHECKs bypassed), `connect.test.ts` (which runs the command through a shell, with a stand-in launcher and ssh, in a state folder with a space, a `%` and a `~` in its path, and reads back the arguments ssh receives and the folder it starts in), `machines.migration.test.ts` (the CHECKs) and `machines-tool.test.ts` (a hostile add or update through the tool stores nothing, and no address, key reference or note reaches the log).

## A harness on a server

A harness on a server signs in to nothing there. It is pointed at this installation's [LLM endpoint](../reference/llm-endpoint.md) with a key made for its starter's seat ([seat keys](../runtime/auth.md#seat-keys)), so the accounts the operator connected serve it, and the key stops when the seat does. The starter is a session in the tree that holds the seat and runs the harness as one command; the harness is a process on the server, not a session here ([decision](https://github.com/example-org/private-repo/blob/main/1p/plans/machines/decisions/2026-nov/general.md#a-harness-on-another-machine-is-a-process-its-starter-runs-for-now)).

### `seat_key`

`machines({ action: "seat_key", name })` (`runtime/src/agents/tools/machines-seat-key.ts`) calls `makeSeatKey` with the tool's own session key and sandboxed flag for `machine:<name>`. The seat stays a claim made with `lock`; this action makes none. It refuses `local` (`local_machine`: a harness here uses the installation directly), a damaged record (`machine_damaged`) and a machine not in the list (`not_found`), and the tool's own refusals of a sandboxed session, the passthrough agent, an agent-to-agent chat and a remote peer's turn apply as for every action. Any other refusal is `makeSeatKey`'s own code, sentence and `nextAction`, word for word: with the switch off it is `switch_off`, "The operator has not allowed agents to make seat keys. It is a switch on Admin > API keys; ask the operator whether to turn it on, and do not look for another key." A making that failed is the fault `seat_key_failed`.

The answer carries the key's vault reference (`vault:{<item-id>}`), its id, its expiry and when it stops, the endpoint as the server sees it (`$P1_ENDPOINT` and each surface's base path), the public base URLs when the installation knows its address, and `connect.command`. It never has the key: neither the answer nor the log can carry it. The log line is `evt=machine-seat-key` with the machine, the key id and the session. A second call for the same seat gives the same key, with a new port on the server. If the seat listener (below) cannot be opened, the key is still made and the answer is the fault `seat_listener_unavailable`, with no command.

### The command

`runtime/src/machines/seat-harness.ts` builds it from the general command's parts (`connect.ts`, unchanged), and it differs in four things only, each pinned by `seat-harness.test.ts`:

```
player-one-vault file KEY_FILE='vault:{<ssh key>}' SEAT_KEY_FILE='vault:{<seat key>}' -- sh -c '<the seat script>' sh '<port>' '<user>@<host>' '<known_hosts folder>' '<machine>' '<server port>' '<seat listener port>' '<the server constant>'
```

The agent adds its command for the server as one more argument and runs the whole with `exec`.

- **The key goes over ssh's standard input.** The launcher writes both items to owner-only files for the command's life, as it does for the general command. The local script opens the seat key's file and removes it at once, then pipes the key, a newline and the agent's command to ssh. So the key is on no command line here (local `ps`), none on the server, and in no shell history; the only file it touched is the launcher's, for the moment between writing and removal.
- **The server runs a constant** (`SEAT_REMOTE_SCRIPT`, under `exec sh -c`, so its parent is sshd's session process whatever the account's login shell). It reads the key into the shell variable `P1_SEAT_KEY`, never exported, reads the agent's command and runs it in a subshell with standard input closed and `P1_ENDPOINT` set. The agent's command hands the key to the harness by name (`ANTHROPIC_AUTH_TOKEN="$P1_SEAT_KEY"`, or `P1_SEAT_KEY="$P1_SEAT_KEY"` for Codex's `env_key`), so it lives in the harness's environment and memory while it runs and nowhere else. The command's status comes back as the command's own.
- **Ending the connection ends the harness, once sshd on the server knows it has ended.** A command over an ssh session with no terminal outlives the connection: on the M5 VM, `sleep` started that way was reparented to init when the client went (2026-11-12), and so was an `npm install` whose local ssh had timed out. `ssh -t` would hang the group up, but a terminal's line discipline echoes standard input, the key included, so it is not used. Instead the server constant runs a watcher beside the command: when its shell's parent changes, sshd's session process has gone, and it sends TERM to the session's process group, then KILL five seconds later. It reads its parent from `/proc/$$/stat` (the fourth field counted after the last `)`, since the command name may hold spaces and brackets), falls back to `ps -o ppid=`, and exits 98 before running anything when it can do neither (a minimal container, BusyBox's `ps`), since the watcher could then never fire. A connection closed cleanly (the command stopped here, or ssh killed) is noticed at once. After a network break, `ServerAlive*` ends the local ssh within a minute, but sshd has no `ClientAlive` by default, so the server's session and the harness can last until TCP keepalive gives up, about two hours; the harness has no endpoint in that time, and its key still ends with the seat.
- **Locally, no stop to the script can leave ssh running.** ssh is the last part of a pipeline, so the script runs the pipeline in the background and waits, with a trap that ends ssh when the script is told to stop. The trap is set before ssh starts and falls back to `$!`, so a TERM between starting the pipeline and noting its pid still ends ssh, and one before means ssh never starts. Without it, a TERM to the launcher alone (which passes its stop to its child, not to a group) left ssh, the connection and the harness running. A SIGKILL to the launcher alone still leaves its child running: that is the launcher's own behaviour, and `exec`'s stop ends the whole process group.
- **The endpoint is carried over the connection,** whether or not the server can reach the installation: one reverse forward from `127.0.0.1:<server port>` on the server to the seat listener here, `127.0.0.1:<its port>` ([below](#the-seat-listener)), never the gateway's main port. It replaces the general command's `ClearAllForwardings=yes`, which clears forwards given on the command line too. Both ports are numbers the module checks; the server port is picked at random from 20000 to 59999 on every call, so a second harness on one seat, or a port already in use there, needs only another `seat_key`. `-F none` still reads no config file, and the agent's text is never an ssh option, so this is the only forward there can be. `ExitOnForwardFailure=yes` makes a port already taken fail the command (`remote port forwarding failed`), and `ServerAliveInterval=15`, `ServerAliveCountMax=4` let the client notice a dead link within a minute.

### The seat listener

Everything that comes through the forward arrives from 127.0.0.1, with a loopback `Host` and no forwarding headers. On the gateway's main port that is a local client: the adversarial review of 2026-11-12 found that any process on the server (another account there, a prompt-injected harness, the server's whole network when its sshd has `GatewayPorts yes`) would then get full access under auth mode `none`, could set the user header under `trusted-proxy` with 127.0.0.1 trusted, and under a token or password would guess without a rate limit and reach silent local pairing, the local-admin session kill and readiness details. So the forward reaches a listener of its own (`runtime/src/gateway/seat-listener.ts`), which hands requests to the LLM endpoint's own handler (`protocol-proxy-http.ts`, its auth and routes shared, not copied) and to nothing else:

- **Only the model routes a seat key opens,** the paths under `PROTOCOL_PROXY_ENDPOINTS`; any other path is 404, a WebSocket upgrade or `CONNECT` is answered 404 and closed, and with the endpoint switched off (`gateway.http.endpoints.proxy.enabled: false`) every path is 404.
- **Only a seat key its gate passes.** The endpoint handler never accepts the gateway's own credential (`allowGatewayAuth: false`), and the listener tells it in code to serve seat keys alone (`acceptApiKey`, a `seat_keys` row for the key), applied in the key check itself (`authorizeHttpGatewayConnect`), before the failure count is reset and the use is metered: no key, the gateway token, a password and an ordinary `completions` key are 401, whatever the gateway's auth mode, `none` and `trusted-proxy` included.
- **Nothing is local, trusted or exempt.** It passes no trusted proxies and no real-IP fallback, keeps its own rate limiter with the loopback exemption off, and removes every forwarding and identity header (`x-forwarded-*`, `forwarded`, `x-real-ip`, `tailscale-*`, and the configured trusted-proxy user header and required headers) before the handler reads the request. Every refused key counts as a failed attempt, an ordinary key refused here included, and a refused key is never metered as a use. All forwarded traffic shares one failure budget, so a hostile account on the server can lock the forward out for five minutes at a time; it cannot guess a key.
- **127.0.0.1 only, plain http, a port the OS picks,** in the gateway process. It opens lazily, on the first `seat_key` that gives a key, and stays open for the life of the process; `seat_key` reads its port in-process. Outside the running gateway (`isGatewayProcess()` false, as in a CLI `agent --local` run), `seat_key` answers the fault `seat_key_needs_gateway` before making a key, since a listener opened there would die with the run.
- **Bounded:** at most 64 connections (`server.maxConnections`; more are closed at once), a 10 second headers timeout, a 60 second timeout for receiving a request (a streamed answer is not cut), a 5 second keep-alive, and an `error` handler that logs and never throws, so one account on the server cannot use up the gateway's file descriptors or crash it with an accept error. Being always loopback and plain http, the command works whatever the main bind (`loopback`, `lan`, `tailnet`, `custom`) and with TLS on the main port.
- **Why not the main handler with its sockets marked:** every stage of that handler would have to honour the mark, and a stage added later that did not would reopen the hole. A listener that can reach only the endpoint's handler has nothing else to reach. A Unix socket would need `-R` to a socket path and a socket-aware harness on the far side; Claude Code and Codex take an `http://` base URL, so loopback TCP it is.

The tests are `seat-listener.test.ts` (each of the above, with seat keys made in a real database) and the `seat_key` tests in `machines-tool.seat-key.test.ts`.

### What is left on the server

When the work ends: the harness's install and its own settings (Codex's `config.toml` names the key's variable, not the key), its transcripts and the working folder. This flow writes the key to no file and no command line there. A harness tool that prints its environment could put it into a transcript: on the re-check a Claude Code Bash tool did see it (`printenv ANTHROPIC_AUTH_TOKEN | wc -c` gave 47). Claude Code's documented `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` strips it from tool processes, but needs bubblewrap, and Claude Code refused to start with it on the VM, which has none. That is the bound left, and it is bounded by the key itself, which opens model calls on this endpoint only, stops when the seat ends and lasts a day at most. On the dev host's live run nothing key-shaped was left in the account's home afterwards. The same carrier, standard input into an unexported variable, suits a git token later; git tokens are not built.

### The live run (2026-11-12)

A dev installation from this tree, on the dev host, with the M5 VM as the server (a throwaway account, its own key pair, the private key put in the vault the way a card's secret field does). An agent turn added the server, listed it, took a seat and had the key made, and built the right command for Claude Code and then Codex from the skills. Its `exec` failed only because the dev host has no vault broker (`connect ENOENT /run/player-one-vault/control.sock`); the agent's exact commands were then run by hand with a stand-in for the launcher. Claude Code (`claude-haiku-5-5`, strict Anthropic surface) and Codex (`openai-codex/gpt-6-luna` on a ChatGPT plan, model description overridden) each wrote and ran a small script in a working folder there and answered. The VM could not reach the dev host (`000` on its address), so the forward carried every call. Giving the seat back turned the key's next call from 200 to 401 within five seconds, and stopping the launcher ended Claude Code and its tool processes on the server within twelve.

The re-check after the review (2026-11-12, the same setup): the command's forward went to the seat listener (`evt=seat-listener-open`, its port in the command, not the main port's). From the VM through the forward, `/`, `/health` and a WebSocket upgrade got 404; the models route got 401 with no key, with the dev installation's gateway token, and with forged `x-forwarded-for` and `x-forwarded-user` headers; it got 200 with the seat key. Claude Code wrote `sum.py` there and answered `55`, with the agent's exact command run by hand for the same reason as before. Giving the seat back turned the key's calls from 200 to 401. The record is in `engram/inbox/2026-11-12-machines-harness-on-a-server.md`.

## The skill

`machines` (`runtime/assets/skills/machines/SKILL.md`) is a platform skill, found by search and named in `coding-router` and `acp-router`. It covers finding and choosing a machine; asking the operator, the first time a harness is wanted, whether to run it here or set up a remote server together; taking a seat with `lock` before starting and giving it back after, the starter holding the seat for a harness; measuring a machine on arrival and writing the findings back with `update`; and picking another machine when this one is too tight.

`machines-ssh`, its child, covers a server over SSH: adding one with the operator (the private key into the vault through a secret field), the first connection and its host key, measuring and writing it back, choosing another machine, and starting a harness there with `seat_key`, with what is left afterwards and what to tell the operator when the switch is off. The harnesses' own steps on a server are in `claude-code-setup` and `codex-setup` ("On another machine"); every harness setup skill names the switch.

## Backup

The backup census carries the table as an `instance` store with the filter `kind <> 'local'`, and the `machines` folder of the state directory, where the known_hosts files are, as an `instance` path. A key reference whose vault item did not travel names nothing on the target, and the machine fails to connect until its key is added there. The fresh check does not read machines, so a restore onto a target that already holds servers merges them by name instead of calling the target in use.
