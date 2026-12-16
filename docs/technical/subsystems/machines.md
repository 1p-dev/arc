# Machines

Machines is the list of places work can run: the installation's own machine, servers reached over SSH, and computers paired through Sidekick. Agents read it to find somewhere to run heavy work, and they do the setting up and the work themselves, guided by a skill. The registry installs nothing, starts nothing and manages nothing. The design is in [private-repo/1p/plans/machines/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/machines/PLAN.md). This page covers phase 1 (the table, the record, the rules at its boundary, the `machines` tool and the skill), where a harness on another machine runs now and what the harness agents round removed of phase 2 ([A harness on another machine](#a-harness-on-another-machine)), and phase 3's first layer, paired computers ([A harness on a paired computer](#a-harness-on-a-paired-computer)). The Machines page comes later.

## The table

One table, `machines`, in `1p.db` at schema version 63, created by `ensureMachinesSchema` in `runtime/src/player-one-db/machines-schema.ts` and chained after locks (62) in `migratePlayerOneDb`. The version is a named constant, `MACHINES_SCHEMA_VERSION = LOCKS_SCHEMA_VERSION + 1`, never a literal, so the next table chains after it. `runtime/src/machines/store.ts` is the only module that reads or writes the table, and `runtime/src/machines/store.one-owner.test.ts` holds the tree to that.

| Column | Holds |
|---|---|
| `name` | the key: a lower-case slug of at most 32 characters. Its seat resource is `machine:<name>` |
| `kind` | `local`, `ssh` or `sidekick` (a computer paired through Sidekick) |
| `host`, `port`, `user`, `key_ref` | an ssh server's address and the vault reference of its private key. All four for `ssh`, none for `local` or `sidekick` |
| `node_id` | a paired computer's node id, the device id its pairing gave it, which `exec`'s `node` takes. Only for `sidekick`, and unique among the rows that have one (`idx_machines_node`) |
| `setup_json` | what was found installed: a list of harnesses and tools |
| `room_json` | memory, disk and cores as last measured, or null |
| `notes` | a bounded paragraph |
| `created_by`, `created_at`, `updated_by`, `updated_at` | who made and last changed the row, and when |

The schema's CHECKs are the invariants no later image relaxes, and they hold each field an ssh client is handed to the character set the boundary admits: a name of lower-case letters, digits and hyphens; a host of lower-case letters, digits, dots, colons and hyphens that does not begin with a dash or a dot and has no empty label; a user of letters, digits, underscore, dot and hyphen that begins with a letter, digit or underscore and is not all digits; a key reference of `vault:` and an id of letters, digits, underscore and hyphen; a port from 1 to 65535; valid JSON; the all-or-none rule for the four address columns; and the one row named `local` being the local machine, with no server allowed that name; and no name that begins `damaged-` and a digit, which is how an unreadable record is called. A CHECK can say a host is plain, not that it is a valid name, so the boundary's readers check the rest and the store reads every row back through them (below). The length limits of the free fields are not CHECKs, because SQLite can only change a CHECK by rebuilding the table.

Paired computers came with schema version 69 (`MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION`, chained after the memory copies' report): the kind `sidekick`, the `node_id` column (letters, digits and `._:-`, at most 128, beginning with a letter or digit), and the all-or-none rule widened so a `sidekick` row has its node id and no address. That needed the one rebuild: `ensureMachinesSchema` finds a table with no `node_id`, makes the new one beside it, copies every row with its row number (a damaged record's handle is its row number) and drops the old one, in one transaction, after the boot's pre-migration copy of 1p.db. A row that broke the old CHECKs, which only a bypassed CHECK leaves, is not copied, since the new CHECKs refuse it for the same reason and it was read as damaged; the rebuild logs `evt=machines-table-rebuilt` with the rows copied and any skipped. `machines.migration.test.ts` pins the rebuild with rows in the table.

## The installation's own machine

`local` is always in the list. It is a constant in the code (`defaultLocalMachine` in `types.ts`), not a seeded row, and the store merges it into every answer. A row is stored only when an agent first records what it found on it, with `machines update`. The reasons: the list is complete on a database nobody has written to, after a restore and after a raw delete, with no migration seed to run or to go missing; and its record describes one host, so the backup census leaves it out (`MACHINES_CARRIED`, `kind <> 'local'`) and a restore never writes the source host's figures over the target's. A row named `local` that does not read as the local machine is ignored for the constant. `local` cannot be removed, added or given an address.

## A machine's record

- **Setup:** one entry for each harness or tool: `name`, `kind` (`harness` or `tool`), `installed`, `signedIn` when it applies, a `version` when known, and `checkedAt` and `checkedBy`. An update merges its entries in by name and leaves the rest. At most 40 entries.
- **Room:** `memoryMb`, `diskFreeMb` and `cores`, with `measuredAt` and `measuredBy`. An update merges the figures it carries over the last measurement and restamps it.
- **Notes:** one paragraph of at most 1,000 characters. Line breaks fold into spaces. An update replaces them, and an empty string clears them.
- **Who and when:** the tool stamps `checkedBy`, `measuredBy`, `createdBy` and `updatedBy` with the calling session's agent id and the time. A caller cannot name them: a setup entry or a room with a stamp of its own is refused.
- **The limit:** the list holds at most 50 servers and paired computers, not counting the local machine. The count is taken inside the write lock, so two adds racing for the last place leave one winner, and the other gets `machines_full`, which says to remove a server that is no longer used.

## Seats

A seat is not stored here. It is a claim in the [lock pool](https://github.com/example-org/private-repo/blob/main/1p/plans/arc/sections/06-approvals-secrets-and-locks.md#locks): `kind: "shared"` on the resource `machine:<name>`, with no `seats` limit, so no claim shuts anyone out and each agent judges the room from the figures, the notes and who is already there. `machines list` and `get` read the pool with the locks module's own read function (`listActiveLockRows`, one read for the whole list) and show, for each held claim, the session's key and label, its agent, team, task, reason and expiry. A session's label can run to hundreds of characters with line breaks, so it is clipped to 64 characters and read as one line of text somebody else wrote; one with a control or invisible character shows no label. A claim past its expiry that the sweeper has not yet ended is not shown, and claims waiting for the machine are counted as `queued`. The tool makes no claim and ends none. A seat makes no key. A harness on another machine is a harness agent run through Sidekick ([below](#a-harness-on-another-machine)).

## The tool

`machines` is in the active-agent group (`TOOLS_ANY_ACTIVE`): loadable by every active agent, never force-loaded or hinted, and in the `machines` toolset beside `lock`.

| Action | What it does |
|---|---|
| `list` | Every machine, this one first, in a short form, each with its seats. Filters: `team`, `agent`, `task` (all matched against one held seat, the task by substring) and `harness` (installed in the setup). A seat filter keeps the machines that have a matching seat and shows all of their seats |
| `get` | One machine, whole, with its key reference, every seat, the seat resource, and how to reach it |
| `add` | A server: `name`, `host`, `user`, `key_ref`, optional `port` (22), and optionally its first `setup`, `room` and `notes` |
| `update` | Setup, room and notes, and a server's `host`, `port`, `user` or `key_ref`, a part at a time |
| `remove` | A server. It says how many seats were held, which time out on their own |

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

For `local`, `get` says to run commands here with `exec` and names `acp-router` for a harness.

### Who may call it

Anyone but a sandboxed session may read and change the list. There is no owner gate, no operator-only action and no prompt, as with other tools: adding, removing and re-pointing a server, and removing a damaged record by its handle, are open to every turn, whoever started it, a channel contact, a hook, a cron run or an app on the API included.

Two rulings of Frank's, both of 2026-11-12, decide this. The first: warnings are kept few, so that people still read them. The second: the machines tool does not gate on the owner flag. The one operator-only switch this work had, the seat-key switch on the API keys page, went with machine seat keys (below).

The one rule is of who the session is, not who is speaking, and it is the one `lock` has for a sandboxed session. The tool refuses every action, with `sandbox_forbidden`, to a sandboxed session, the passthrough agent, an agent-to-agent chat, and a turn a remote peer started (the operator's own harness acting for them over MCP, which carries the owner flag, is not a peer, and neither is a harness agent's session of this installation reporting to the chat that started it, here or on a paired computer: `isRemotePeerInputProvenance`, `runtime/src/sessions/input-provenance.ts`). Sandboxed agents do not hold the tool at all, so this is a second line.

What keeps the list safe is not who asks but what is stored and how it is used, and none of it asks anyone anything: every value is checked at the boundary, every row is read back through those checks on the way out, and the command `get` returns quotes what it holds and runs ssh on Player One's own settings. These are described below.

A change is logged as `evt=machine-changed` with the machine's name, kind, which parts changed and the caller, never the host, user, key reference or notes. A refusal is logged as `evt=machines-refused` with the reason.

## Hostile input

Every agent that reads a record trusts it for where to connect, so what is stored is validated once, at the boundary (`runtime/src/machines/validate.ts`), and every row is read back through the same readers on the way out (`runtime/src/machines/row.ts`).

- **Host:** a host name of letters, digits and hyphens in dot-separated labels, a dotted IPv4 address, or an IPv6 address. IPv6 is accepted with or without brackets and stored without. An internationalised name is stored as its punycode form. Each label is checked for plain characters before it is converted, because the converter reads its input as the host of a URL and stops at a `/`, `?` or `#`. Refused: a leading dash (an ssh option such as `-oProxyCommand=...`), a `user@` prefix, a port, a scheme or a path, any space, control or invisible character (a leading byte-order mark included), shell metacharacters, an IPv6 zone id, an empty label, and a last label that a resolver would read as a number (`127.1`, `0x7f.1`).
- **User:** an account name of letters, digits, underscore, dot and hyphen, at most 64 characters, beginning with a letter, digit or underscore and not all digits (which reads as a uid). No `@`, no leading dash or dot. The table's CHECK holds the same rule; a table made with the older rule (a letter or underscore first) is rebuilt once on boot, keeping every row and its row number (schema version `MACHINES_USER_RULE_SCHEMA_VERSION`).
- **Port:** a whole number from 1 to 65535.
- **Key reference:** `vault:<item-id>`, with the braced form `vault:{<item-id>}` read as the same. A key pasted by mistake is refused and never echoed back.
- **Name:** ASCII letters, digits and hyphens, folded to lower case, so `Box` and `box` are one machine. The characters are checked before the fold because lower-casing turns the Kelvin sign into an ASCII letter. `local` is reserved, and so is any name that begins `damaged-` and a digit (below).
- **Objects an agent sends** (a setup entry, a room) are read field by field and an unknown key is refused, `__proto__` and `constructor` included. The tool's schema refuses an undeclared key before the tool runs.
- **Free text** goes through the one reader for text somebody else wrote (`readA2aPeerText`): bounded in code points, no control, bidirectional or invisible character.

### A row is not trusted on read

A row can reach the table without passing the boundary: a backup restored from elsewhere, a file edited by hand, a CHECK bypassed. The store reads each row back through `readMachineName`, `readHost`, `readUser`, `readPort` and `readKeyRef`, and each must come out unchanged. One that does not is a damaged record: it has no address, `get` says it is damaged and gives no command, `list` marks it `kind: "damaged"`, and nothing it stored of its address reaches the answer, since its words are fixed. A damaged record keeps its own name when that is a valid, unreserved one. When the stored name fails the slug check, or is of the reserved form, the record is shown under a handle, `damaged-<rowid>`, which `get` and `remove` accept: the row could not otherwise be named, and `remove` only takes names that pass the check. A handle is unique because a row number is, and no machine can be given a name that begins `damaged-` and a digit (the validator and the table's CHECK both refuse it), so two rows never share a displayed name and a machine is never mistaken for a handle. A handle resolves only to a record that is damaged and shown under exactly that handle. A damaged record cannot be updated; it is removed, by name or handle, by any turn, and the machine added again. The free fields are read back the same way: a setup entry, version, note or figure that does not read is left out, and the setup list is held to its cap. Rows are also quoted in the command (above), so a damaged row would build nothing and a value that slipped through still could not break out.

The tests that pin these are `validate.hostile.test.ts`, `row.test.ts` (rows that never passed the boundary, including a key reference of `vault:a}' ;evil;'`), `service.test.ts` (the same rows inserted past the store with the CHECKs bypassed), `connect.test.ts` (which runs the command through a shell, with a stand-in launcher and ssh, in a state folder with a space, a `%` and a `~` in its path, and reads back the arguments ssh receives and the folder it starts in), `machines.migration.test.ts` (the CHECKs) and `machines-tool.test.ts` (a hostile add or update through the tool stores nothing, and no address, key reference or note reaches the log).

## A harness on another machine

A harness on another machine is a harness agent whose machine the operator set on its page to a computer paired through Sidekick. Arc's own ACP client starts it there over a Sidekick process stream, and it calls this installation's endpoint on its session's own key ([Coding harness: on a paired computer](coding-harness.md#on-a-paired-computer)). A server reached over ssh runs a harness only with Sidekick running there, paired as a computer. ssh machines and seats stay for other work: a command over ssh with `get`'s command, and a seat as a shared claim on `machine:<name>`.

**What was removed (lane G of the harness agents round, 21 November 2026).** Before harness agents, a harness on a server or a paired computer was a process its starter ran there on a key made for the starter's seat: the tool's `seat_key` action (`machines-seat-key.ts`, `-made.ts`, `-paired.ts`), which called `makeSeatKey` while the operator's switch **Let agents make seat keys** was on; the ssh seat command (`runtime/src/machines/seat-harness.ts`), which piped the key over ssh's standard input into an unexported variable on the server and carried the endpoint back over one reverse forward to the seat listener; and, on a paired computer, an `exec` recipe with the key in its `env`, with the seat's key also good for `/mcp` as a seat principal. All of it went: the action, the command and its forward, `makeSeatKey` with what only it used (`decide`, `make`, `refusals`), the switch (`seat-keys/switch.ts`, `apikeys.setSeatKeys`), the `ek_` seat principal on `/mcp` ([Player One MCP](player-one-mcp.md#machine-seat-keys-are-refused)) and the lock pool's claim-ended hook, whose only listener was the machine seat keys ([Locks](locks.md)). A machine seat key an older build left live never works again: the key check refuses any seat key that is not a harness session's on its row alone, and the boot sweep ends each one as `retired` and removes its vault item, so the API keys page shows it ended. The design and the live run of 2026-11-12 (a dev installation with a throwaway VM as the server, Claude Code and Codex each answering through the forward, and the key turning from 200 to 401 within seconds of the seat being given back) are recorded in the git history of this page.

### The seat listener

The seat listener stays, for the harness sessions the gateway runs on this machine. Each session routed through Arc's endpoint (Claude Code, Codex, Kimi Code, OpenCode or GitHub Copilot CLI) has a seat key of its own (`harness:<name>`, `runtime/src/seat-keys/harness-session.ts`), and its base URL is this listener's. A harness here calls from 127.0.0.1, with a loopback `Host` and no forwarding headers. On the gateway's main port that is a local client: the adversarial review of 2026-11-12 found that any process that reached it would then get full access under auth mode `none`, could set the user header under `trusted-proxy` with 127.0.0.1 trusted, and under a token or password would guess without a rate limit and reach silent local pairing, the local-admin session kill and readiness details. So a harness reaches a listener of its own (`runtime/src/gateway/seat-listener.ts`), which hands requests to the LLM endpoint's own handler (`protocol-proxy-http.ts`, its auth and routes shared, not copied) and to nothing else:

- **Only the model routes a seat key opens,** the paths under `PROTOCOL_PROXY_ENDPOINTS`; any other path is 404, a WebSocket upgrade or `CONNECT` is answered 404 and closed, and with the endpoint switched off (`gateway.http.endpoints.proxy.enabled: false`) every path is 404.
- **Only a harness session's seat key its gate passes.** The endpoint handler never accepts the gateway's own credential (`allowGatewayAuth: false`), and the listener tells it in code to serve those keys alone (`acceptApiKey`), applied in the key check itself (`authorizeHttpGatewayConnect`), before the failure count is reset and the use is metered: no key, the gateway token, a password, an ordinary `completions` key and a machine seat key an older build made are 401, whatever the gateway's auth mode, `none` and `trusted-proxy` included.
- **Nothing is local, trusted or exempt.** It passes no trusted proxies and no real-IP fallback, keeps its own rate limiter with the loopback exemption off, and removes every forwarding and identity header (`x-forwarded-*`, `forwarded`, `x-real-ip`, `tailscale-*`, and the configured trusted-proxy user header and required headers) before the handler reads the request. Every refused key counts as a failed attempt, an ordinary key refused here included, and a refused key is never metered as a use. All its traffic shares one failure budget, so another process on this machine can lock it out for five minutes at a time; it cannot guess a key.
- **127.0.0.1 only, plain http, a port the OS picks,** in the gateway process. It opens lazily, on the first harness session key made, and stays open for the life of the process. A key is made only in the gateway process (`isGatewayProcess`), where the listener lives.
- **Bounded:** at most 64 connections (`server.maxConnections`; more are closed at once), a 10 second headers timeout, a 60 second timeout for receiving a request (a streamed answer is not cut), a 5 second keep-alive, and an `error` handler that logs and never throws, so one process cannot use up the gateway's file descriptors or crash it with an accept error. Being always loopback and plain http, it works whatever the main bind (`loopback`, `lan`, `tailnet`, `custom`) and with TLS on the main port.
- **Why not the main handler with its sockets marked:** every stage of that handler would have to honour the mark, and a stage added later that did not would reopen the hole. A listener that can reach only the endpoint's handler has nothing else to reach. The harnesses take an `http://` base URL, so loopback TCP it is.

The tests are `seat-listener.test.ts` (each of the above, a stored machine seat key refused included) and `seat-keys/machine-seat-key-retired.test.ts` (a stored machine seat key refused at the endpoint gate, on every key route and at `/mcp`, even when the session store cannot be read).

## A harness on a paired computer

A computer paired through Sidekick (a PC, a Mac, a Linux server running Sidekick's service) is a machine of kind `sidekick`, reached with `exec` and `host: "node"` rather than ssh. Its record holds only the node id; what the computer is called, whether it is connected, its access and its hardware are the pairing's and the live connection's, read from `node.list` each time the list is (`runtime/src/machines/paired.ts`, pure, over the nodes the tool reads).

- **list** shows each paired computer's record with `computer`: its shown name (the pairing's label, else its own name, as every surface shows it), `connected`, `platform`, the `hardware` phrase, `memoryGb` and `cpu` read from that phrase (`<make and model>, <processor>, <memory> GB`, the companions' `MachineHardware`; a phrase that does not end in a memory figure gives neither), its `access` and `runsCommands` (`sidekickCapsAdmitShell`). A record whose node is not paired here shows `paired: false`. The paired computers no record holds yet are under `pairedComputersNotListed`: a node counts when it is paired and not a browser, and either connected with `shell.run` or offline with the hardware or machine id it reported. When `node.list` cannot be read the list answers with the records alone and a note.
- **add** takes `kind: "sidekick"` and `node`, the name on the computer's Sidekick line or its node id, which the tool resolves among the paired computers (`resolveNodeMatches`, `pickPairedComputer`) and stores as the node id; an address on such an add is refused, a name no paired computer answers to is `computer_not_found` with the computers there are, and a second record for one computer is `machine_exists` naming the first. update cannot change a node; remove and add again.
- **get** answers `connect.how: "sidekick-exec"` with the node.
- **Only a turn that may reach the operator's computers** sees what a paired computer is (`computer`, `pairedComputersNotListed`), or adds one: the tool asks the decider `exec` on a node, `nodes` and the browser ask (`resolveOperatorDeviceRefusal`, `agents/tools/policy/operator-devices.ts`), failing closed if it throws, and answers `operator_devices_only` with its sentence. The records themselves stay readable to every turn the tool admits, as a server's are.

A harness agent whose machine is such a record runs on that computer ([above](#a-harness-on-another-machine)); only the operator sets the machine, on the agent's page. `exec` on the node stays for any other command there.

## The skill

`machines` (`runtime/assets/skills/machines/SKILL.md`) is a platform skill, found by search and named in `coding-router` and `acp-router`. It covers finding and choosing a machine; asking the operator, the first time a harness is wanted, whether to run it here or set up a remote server together; taking a seat with `lock` before starting and giving it back after; measuring a machine on arrival and writing the findings back with `update`; and picking another machine when this one is too tight.

`machines-sidekick`, a child, covers a paired computer as a machine: choosing it by its memory, running commands there with `exec` on its node, and a harness agent there, which the operator sets to run on that computer on the agent's page. Each setup skill's "On a paired computer" section holds that harness's own part there. The `machines` skill also owns where heavy work runs (a full suite, a whole-repo type-check, a build, a browser, a big install go to a machine with memory, never this instance's container), linked from `coding-router`.

`machines-ssh`, its child, covers a server over SSH: adding one with the operator (the private key into the vault through a secret field), the first connection and its host key, measuring and writing it back, and choosing another machine. A harness on a server needs Sidekick running there, paired as a computer.

## Backup

The backup census carries the table as an `instance` store with the filter `kind <> 'local'`, and the `machines` folder of the state directory, where the known_hosts files are, as an `instance` path. A key reference whose vault item did not travel names nothing on the target, and the machine fails to connect until its key is added there. The fresh check does not read machines, so a restore onto a target that already holds servers merges them by name instead of calling the target in use.

An older image rolled back onto this database reads a `sidekick` row as damaged (its kind is unknown there) and still writes ssh rows, whose `node_id` defaults to null; an agent following that image's skill may remove the damaged record, and the computer is added again after the roll forward. A paired computer's record travels in a backup too, and names a node the target has not paired, so the list shows it with `paired: false` until it is removed and the computer, once paired there, added again.
