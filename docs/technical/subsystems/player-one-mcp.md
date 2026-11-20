# Player One MCP server

This page explains how a coding harness connects to Player One over MCP. On screen it is Admin > Communications > MCP (`/admin/mcp`), and its keys are on the MCP tab of Admin > Security > API keys (`/admin/api-keys/mcp`).

A coding harness (Claude Code, Codex, Cursor, VS Code, or any other MCP client) reaches an installation at one address, `<installation>/mcp`, with one API key. Through it the harness talks to Player One's agents, reads their chats, answers the decisions waiting for the operator, notifies the operator, searches Player One's memory, and takes on work Player One's agents leave for it. Everything goes through that one endpoint and that one key: no second login, and nothing to install on the harness's computer.

This is the opposite direction to [Coding harness](coding-harness.md), where Player One drives a coding CLI over ACP. Here the harness drives Player One.

## The endpoint

`/mcp` is a core HTTP route (`registerCoreHttpRoute`, exact path, the handler does its own refusals), registered from `runtime/src/gateway/player-one-http/routes.ts`. The code is `runtime/src/mcp-server/`, which loads `@modelcontextprotocol/sdk` on the first request rather than at boot.

- **Streamable HTTP, stateless.** Each POST gets a new `McpServer` and transport (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), answers at once and keeps nothing. GET and DELETE answer 405. No request is held open and there is no WebSocket.
- **A translator.** Every tool is one or two calls onto ordinary runtime RPC methods, made in process through `dispatchGatewayMethodAs(method, params, caller)` in `runtime/src/gateway/server-plugins.ts`. Where a method lacked something a harness needed (a cursor, a project, a caller-derived answerer), the method gained it, so the UI and the CLI have it too. The MCP code holds no business rules.
- **The caller is built by the server.** The key becomes `internal.apiKeyCaller` on a synthetic operator client (`runtime/src/gateway/api-key-caller.ts`), with the key id, its contact, its name, its scopes and the methods it may call. `authorizeGatewayMethod` refuses any method outside that list before any other check, so `operator.write` alone never opens deletes or configuration. No tool argument can claim an identity: who is speaking is decided by the method, from the caller (`resolveCallerIdentity`).
- **Only the key's tools exist.** The server registers the tools the key's scopes open, so `tools/list` shows exactly those, and a call to any other tool is the SDK's own "not found".

On a Compose deployment the route is a Traefik `Path(\`/mcp\`)` router to the runtime in `ops/deploy/docker-compose.yml`; in local development `ui/vite.config.ts` proxies it. A Kubernetes ingress needs the same exact-path rule, or the UI's catch-all answers the harness.

## Connecting a harness

1. The operator makes a key on API keys > MCP (`/admin/api-keys/mcp`): a name such as "Claude Code (laptop)", the ticks for what it may do, and optionally Owner. The token (`ek_...`) is shown once; only its hash is stored, in the `api_keys` table of 1p.db, beside the model keys. While a key just made or reissued is held and has been copied nowhere, the MCP page and the harness-key dialog on API keys ask before they are left (`UNSAVED_HARNESS_KEY_WARNING` in `ui/src/lib/harnessKeys.ts`); a pasted key never asks.
2. The harness adds the server. The MCP page shows one line per client with `<key>` where the key goes, and the key-created dialog shows the same lines with the key filled in. Both draw them from one module, `ui/src/lib/harnessConnect.ts`, which cites each client's own documentation. For Claude Code:

   ```
   claude mcp add --transport http player-one https://<installation>/mcp --header "Authorization: Bearer <key>"
   ```

   A client that only runs local (stdio) servers goes through `npx mcp-remote <installation>/mcp --header "Authorization: Bearer <key>"`. Player One ships no stdio package.
3. The operator pastes the setup prompt from the MCP page into the harness. The harness calls `setup` and saves the Player One skill (see below).

Making the key also makes a contact: channel `mcp`, address the key id (`ak_...`), the key's name, an agent the operator verified (`ensureChannelContact` in `runtime/src/gateway/server-methods/api-keys.ts`). That contact is who the harness is in chats, participants and Contacts. Revoking the key leaves the contact, so history stays attributed; a new key is a new contact.

## Scopes and tools

The scope vocabulary is owned by `runtime/src/canon/api-key-scopes.ts`. A key with any `mcp.*` scope carries only `mcp.*` scopes. The tool list is `MCP_TOOLS` in `runtime/src/mcp-server/tools/index.ts`, one file per area.

| Scope | On the page | Tools | Runtime methods |
|---|---|---|---|
| `mcp.read` | Read | `agents_list`, `chats_list`, `chat_read`, `decisions_list`, `inbox` | `agents.list`, `agents.profiles`, `session_index.list`, `chat.history.page`, `operator.listRequests`, `inbox.read` |
| `mcp.chat` | Chat | `chat_start`, `chat_send` | `sessions.create`, `chat.send` |
| `mcp.decide` | Decide | `decision_answer` | `operator.respondToRequest` |
| `mcp.notify` | Notify | `notify_operator` | `operator.notify` |
| `mcp.memory` | Memory | `memory_search`, `memory_read` | `memory_systems.context_search`, `memory_systems.read_file` |
| `mcp.model` | Change a chat's model | none; needs `mcp.chat` | a message that is only `/model` is answered by the door (see below); off by default |
| `mcp.owner` | Owner | none; needs `mcp.chat` | changes how the harness's messages are treated |
| any key | | `setup` | none |

Every read takes a cursor and returns at once. There is no waiting read anywhere: the harness decides how often to look.

- `chat_read(chat, after?)` returns compact rows (speaker, text, sequence), cut to a byte and row budget, and the cursor to pass next time. The speaker is named the way the model's own tag names it, so a harness row reads `agent "Claude Code (laptop)" via MCP, not the operator`, never `User`.
- `chat_start(agent, message, project?)` makes a chat `agent:<agent>:aa:<uuid>` (the shape the sidebar lists as an operator chat), files it under the project, and sends the first message. `chat_start` and `chat_send` return the cursor at acceptance, so `chat_read(after)` finds the reply.
- `decisions_list(after?)` lists pending decisions, newest first without a cursor and oldest first after one. `decision_answer` records the answer as given by the harness: `answeredVia: "mcp"` and the harness's contact as `answeredFrom`, taken from the caller and never from parameters.
- `memory_search` searches every Memory Space with a Fold binding, or one, and never reaches Fold's own admin surface. A `memory_read` ref is `<space>:<path>#L<start>-<end>`.

## What a harness message is

A harness message is never the operator's words. `chat.send` from a key caller does not start a direct run; it enters the durable session-input queue through the attributed peer door, `deliverAttributedPeerSessionInput(params, "mcp")` in `runtime/src/gateway/session-input-runtime.ts`, the same door A2A peers use. The turn is `remote_peer` from `sourceChannel: "mcp"` with peer id `mcp:<key id>`, and the idempotency key is `mcp:<key id>:<id>`, so `chat_send` with the same `id` is delivered once.

The agent reads the message under a tag, `[agent "Claude Code (laptop)" via MCP ✓ c-xxxx, not the operator]` (`runtime/src/sessions/remote-author.ts`). A harness message never runs a slash command, and inline directives in its text are not parsed, with one exception below. The chat must already exist under its own key; a missing chat is refused, never redirected, and hosted and imported-agent chats are refused.

## `/model` from a harness

A key with `mcp.model` (Change a chat's model on the key form, off unless ticked, needs `mcp.chat`) can pin a chat's model by sending a message that is only `/model <provider/model>`, or read the pin with `/model` alone. The door answers it before anything is queued (`runtime/src/gateway/server-methods/chat-send-harness-model.ts`), so no agent turn reads it. It acts only when the key has the scope, the chat is one the harness started (`startedBy`) or its own `mcp` chat with an agent, and the chat is not public and was not started by a stranger (`messageOrigin` is the operator's or unstamped). The pin is `sessions.patch` as the operator's picker makes it, so a pin may choose a not-routable model; a model the catalogue lacks, or whose provider has no account, is refused first. Player One answers with one `harness-model` line in the chat (`Model set to ... for this chat.` or why not) and the same sentence in `chat_send`'s answer, status `handled`. The line is drawn only in a chat the harness owns: a refusal about another chat, or one that is public, is told to the harness alone, so a key never writes a runtime-styled line into a chat that is not its own; the line never echoes the harness's own words. A `/model` inside other text, and every other directive, stays text.

## The owner switch

Without `mcp.owner`, a harness turn is a non-owner turn: owner-only tools stay out of reach, and a message sent while the agent is working waits for its own turn (`steerMode: "defer"`), because a message steered into a running operator turn would inherit that turn's owner tools.

With `mcp.owner` (Owner on the page), `resolveSessionOwnerAuthority` treats a `remote_peer` turn from `sourceChannel: "mcp"` as the owner, with source `delegated`, when the key is live and carries the scope. The key is read at dispatch (`runtime/src/gateway/mcp-owner-delegation.ts`), so revoking it also covers turns already queued. The tag then says `acting for the operator`, the message may steer a running turn, and a delegated turn never stamps the session as owned. An A2A peer never passes this arm.

## Player One leaves work for a harness

The harness stays passive. The operator starts it and says "connect to Player One and watch"; the harness reads its `inbox` when it chooses and answers with `chat_send`. Player One never starts or pushes to a harness. The chat is the inbox, and nothing new is stored:

1. An agent sends with the ordinary `message` tool (shown to the model as `oc_message`): channel `mcp`, target the harness's key id. The `contacts-manage` skill tells agents how.
2. The `mcp` channel is a bundled extension, `runtime/extensions/mcp`, whose send delivers nothing. The delivery mirror every channel send runs writes the message as the agent's row in `agent:<sender>:mcp:default:direct:<key id, lowercased>`. The chat belongs to the agent that sent (`SENDER_OWNED_OUTBOUND_CHANNELS` in `runtime/src/infra/outbound/outbound-session.ts`), so the answer wakes the agent that asked.
3. `inbox(after?)` calls `inbox.read` (`runtime/src/gateway/server-methods/inbox.ts`): rows from anyone but the harness, in its `mcp` chats and in the chats it started with `chat_start`, after an opaque cursor. A row shows once it is two seconds old, so a write in flight is read next time rather than skipped. Without a cursor it answers what is waiting: what others said after the harness last spoke in each chat, within seven days.
4. The harness answers with `chat_send` into that chat, through the door above. The agent's next turn sees the answer as the harness speaking.

## A harness session Player One started

A coding harness Player One runs itself, as an ACP session ([Coding harness](coding-harness.md)), reaches the same endpoint without an API key. Claude Code and Codex sessions get Player One's MCP in their MCP list automatically, with a credential bound to that one session, and see five tools: `manager_respond`, `journal`, `lock`, `teammate_send` and `context_search`. The code is `runtime/src/mcp-server/harness-session/` and the session tools in `runtime/src/mcp-server/tools/` (`session-tools.ts` lists them).

**The credential.** An `eh_` token (32 random bytes), minted in the gateway's memory by the ACP manager before it starts or resumes the session's runtime (`runtime/src/acp/control-plane/harness-mcp.ts`), and bound to the harness session and the session that started it (`spawnedBy`, else `parentSessionKey`). It has no expiry, because a session can work for days (operator, 2026-11-13). It lives as long as the manager keeps that session's runtime: every process the runtime spawns gets the same one, and it is revoked whenever the manager lets the runtime go (the session closes, is reset or deleted, is evicted when idle, or ends a one-shot turn), so a runtime started again gets a new one. Each use also checks that the session still stands as it was bound: its row and ACP state are there, its starter is the same, ACP is on and the harness is still allowed. A "no" revokes it. A gateway restart forgets every token: nothing is written to disk, a backup, a log or a session record. Logs name a credential by its `hs_` id. What makes a leaked one harmless is its reach, not its life: it identifies one session, and its tools reach one chat, that session's journal entries, locks held in that session's name, and the sessions of its own arc (`teammate_send`, by the stored leads, so no other chat).

**How it reaches the harness.** Not through anything the harness keeps. The acpx plugin puts the address (`http://127.0.0.1:<gateway port>/mcp`) and the token in the environment of the `acpx` process it spawns for that session (`PLAYER_ONE_MCP_URL`, `PLAYER_ONE_MCP_TOKEN`). acpx passes its environment to the agent it starts, which is the MCP proxy (`runtime/extensions/acpx/src/runtime-internals/mcp-proxy.mjs`). The proxy removes both variables before it starts the harness, serves the token on a Unix socket in a directory only this user can enter (`p1mcp-*` under the temporary directory, removed when the proxy exits), and adds a stdio server to the session's MCP list on `session/new`, `session/load`, `session/resume` and `session/fork` (acpx uses `session/resume` on every turn after a session's first, since its queue owner restarts after each turn): `player-one`, run as `node mcp-bridge.mjs <socket path> <address>`. The bridge (`mcp-bridge.mjs`) reads the token from the socket and relays each JSON-RPC message to the address as a POST with the token as its bearer header. So the harness's MCP configuration holds only a path and an address, wherever the harness keeps it; Claude Code's SDK, for one, puts it on the `claude` command line, where any process on the machine can read it, which is why the server is not an HTTP entry with the header in it. Code running as the gateway's user, the harness's own tools included, can still reach the socket or the proxy's environment; that is what the credential's narrow reach covers. acpx saves the agent's command line in its session records, and that names the variables and never their values. ACP requires every agent to take stdio MCP servers, so which harness is connected is a per-harness switch, `runtime-internals/harness-mcp.ts` (Claude Code and Codex now). A gateway serving TLS connects no session, since the bridge would not trust its certificate on 127.0.0.1.

**The route.** An `eh_` token is resolved in memory, before the key check, and only on a request straight from this machine: a loopback socket, a loopback `Host`, and no header by which a proxy names a client or itself (`Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP` and the CDN ones); anything else gets the 401 any refused caller gets without the token being looked at. A reverse proxy on the same machine that forwards to the loopback port and adds none of those headers cannot be told from a direct call. A live token is never held back by the limiter. Only an unknown one is gated and counted, on a scope of the per-address limiter of its own, so it never locks a key out; one this process minted and revoked is refused without counting, since every harness on the machine shares the loopback address. Its budgets are counted by the harness session's key (the request budget, and `manager_respond` at 10 a minute), and `manager_respond` also by the starter, at 20 a minute across every harness session it runs.

**`manager_respond(message, id?)`.** It takes no target. It sends to the starter the credential was bound to, through the harness door above (`sendHarnessSessionReport` in `chat-send-harness.ts`, `deliverAttributedPeerSessionInput` with principal `mcp`), as `remote_peer` from `mcp:<harness session key>`, named as that session: its key, led by its label when it has one. The starter reads `[agent "<label> (agent:claude:acp:…)" via MCP, not the operator]`; the turn it starts is never an owner turn, and it waits for a running turn to end. No API key id has the `mcp:agent:…` shape, so the owner switch can never apply. The starter answers with `teammate_send` to the session key, which reaches the harness as its next prompt. The same `id` is delivered once.

**`teammate_send(sessionKey | label, message, replyTo?, id?)`.** A harness messages another session of its arc as any worker does (Frank, 2026-11-17): a sibling, a session in another division, a manager above its own, the main chat that tops the arc (`runtime/src/mcp-server/tools/session-teammate.ts`). It is the agent tool `teammate_send` run for the session the credential was bound to, so its message is a team-chat message from that session through the one door every send uses: the operator's visibility and agent-to-agent settings, the project boundary, the sandbox and the loop limit all apply, and the receiver reads `[Team chat: message from agent "claude", not the operator]` with where the harness sits (`fromPlace`: its label, role and division) in its reply route, never as the operator and never as a manager's order. What the tool adds is the reach: the target must sit in the harness's own tree (`isInSameTree`, the stored leads, no stamp trusted), so a session of another arc, an operator's chat outside the tree and a session that does not exist are all refused in the same words (`No session in your arc has that key or label`), and the key checked is the key delivered to (a label is resolved once, by `sessions.resolve`, and the runtime asks the same question again of the key it delivers to, through `reach` on the agent tool's options). The tree is the stored leads' top, so every session below the main chat that tops the harness's arc is reachable, helpers and other arcs hung under the same chat included: the best the stored links say. A send made during a turn a teammate's message started continues that message's chain (`teamChatChainOfHarnessTurn`, set and cleared by the reply relay), so the loop limit counts it as the next hop and a harness and an agent cannot start a new chain at every turn; a send in any other turn starts a chain. It is counted at 20 a minute by the session's key (`MCP_BUDGET.toolCallsPerKey`), with no cap per target. A harness's message is never the operator's: its row reads as the operator's origin when nothing stamped it and its ACP turns hold no run origin, so the send states origin `remote`, as `manager_respond` does, and the turn it starts in the target cannot reach the operator's paired devices. The retry `id` is scoped to the sending session (receipts are kept per recipient), a `replyTo` entry must be an id (`[\w.:-]{1,64}`), and a halted session sends nothing. The result says `delivered`, with the target's key, the reply id and the hops left; the target's answer comes back as the harness's next prompt, and `manager_respond` stays the way to report to the starter. A harness is a manager's own session only by its row (`leadKeyOf`): a message from it is tagged "From your manager" to nobody but a harness whose lead it is.

**`journal` and `lock`.** Arc's own two tools, the agent tools themselves run for the session the credential was bound to (`session-arc.ts`), with the agent tools' own argument schemas converted for the MCP server, so the two cannot drift. An entry is stamped from the session's own row: its label, its manager, its role and its division, as any worker's is; a claim is held in its name, with its agent and division. `lock` has `claim`, `wait`, `release` and `status`. A queued claim is granted, and a claim that times out is ended, by a typed system entry to the holder's session, which a harness's turn takes as its prompt (below), so a harness waits like any worker and is told. It has no `on_expire`, since a notice never cuts a harness's running turn, and no `break`, which is the operator's, as a harness's turn never is. Both tools re-check the session's standing at each call, as `manager_respond` does.

**System notices.** A typed system entry delivered to a harness session (`deliverSystemSessionInput`: a lock granted or timed out, a timer a manager set for it with a `sessionInput` cron job on `session:<its key>`, a gateway restart that cut its turn) is the harness's prompt, as plain text under `[System notice from Player One (<type>). Not the operator, and not your manager.]` (`runtime/src/acp/harness-system-notice.ts`), and is written to the chat as the system row it is, keyed by its idempotency key, once the harness has answered, so a turn that never reached it is delivered again. It waits for a running turn rather than cutting it (ACP mode `steer`), as a `wake` takes an agent's next turn. Only an entry an ordinary agent would run with its tools is taken (`resolveSystemEntryToolDisable`): a harness runs every turn with all its own tools, so a passive notice is refused. A harness its manager halted takes none until the manager's next message lifts the halt, asked when the notice's turn takes the session (`skipTurn`), since it never sees the stop notice an embedded agent reads in its history. A live voice start (`mode-change`, or any entry on the voice surface) is still refused, since a harness has no voice.

**What the harness is told.** The server's instructions for a session credential say what each of its tools is for, and the first prompt of a connected harness session carries, after the host's rules and ahead of its task: "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter. Before each new step, search with `context_search` on the same MCP." The `acp-router`, `claude-code-setup` and `codex-setup` skills say the same. A connected harness whose tree is an arc's (some session in it, from the chat at its top, is placed in a division, so the management chat's own harness is one, though its row names no division: `isSessionInArcTree`, `sessions/arc-team-store.ts`) is told less (`withHarnessFirstPromptBrief`, `acp/control-plane/harness-mcp.ts`): who its manager is and the tag its messages carry, its keys when it has any, and one line sending it to the installed `arc-harness` skill by path (`<config home>/skill-data/arc-harness/SKILL.md`, the place the boot sync installs every child skill to, which a harness on this machine reads as a file, since the Player One MCP serves no skills). That skill holds how it reports, journals, messages others, keeps its keys and stops, and that a turn is its whole run; its task and brief, `coders.md` and the repository's directive are named in the manager's own directive, which is the task. A harness outside any arc, one that is not connected, and one whose arc lookup failed are told what they were.

**`context_search`.** The agent tool itself (`runtime/src/search/context-search.ts`), run as the starter's agent in the starter's session (`runtime/src/mcp-server/tools/session-search.ts`; Frank's decision D-4c33c7141a18: a harness "can search what its agent can search", with no list of sources drawn up per start). So it reaches what that agent can search and no further: its own memory space, the project's connected sources and code indexes such as `fold:1p`, under the agent source policy; `sources` narrows within that. It never uses the operator key's `memory_search` and `memory_read`, which search every space on the instance. Results are pointers only (`attach: []` is forced: hydration attaches skills and tools to an agent turn, and a harness takes neither); `raw: true` and `action: "read"` (open a hit's file, through the tool's own containment) stay. The actions that change the project's search defaults (`sources`, `sync`, `set_defaults`, `add_defaults`, `remove_defaults`) and `publicChats` are refused. It re-checks standing at each call and is counted at 30 a minute per key. The instructions, the first prompt and `arc-harness` tell a harness to search before each new step or file.

**No Fold token goes to the harness.** A Fold source's MCP authenticates with the Fold API token Player One keeps in the Vault and never hands to a model's process (`fold-api-auth`). Code indexes are reached through the agent's own `context_search` above, inside the runtime, not by giving that token, or one minted per session, to a harness.

## A harness on a seat key

A harness on a paired computer or a server, started on the key its starter had made for its seat there (`machines` `seat_key`, [seat keys](../runtime/auth.md#seat-keys)), reaches the same endpoint on that key, with no key made by hand: a seat's key is good for inference and for the harness MCP ([the machines plan](https://github.com/example-org/private-repo/blob/main/1p/plans/machines/PLAN.md)). It sees the five session tools and nothing else. The code is `runtime/src/mcp-server/seat-principal.ts` and `seat-actor.ts`; the five tools are the harness session's own, run for an actor (`session-actor.ts`) that says whose session they act as, whose starter they report to, how the caller is named, and whether it still stands.

**The route.** An `ek_` key on `/mcp` may hold an MCP scope or `completions`, and which of those keys are served is decided from the key's own rows in the key check itself (`acceptApiKey` on `authorizeHttpGatewayConnect`), before the failure count is reset: a key with a `seat_keys` row whose resource is `machine:<name>` is a seat principal, built from that row alone (key id, holder, agent, machine, harness, task); a key with no seat row and an MCP scope is an MCP key as before; anything else, a gateway-made `harness:<name>` seat's key and an ordinary `completions` key included, is the same 401, counted as a failed guess as it always was. The seat-key gate runs inside the key lookup (`seat-keys/gate.ts`), so a key whose seat ended never resolves, and its 401 is not counted (`isKnownSeatKeyToken`). It is taken from any host, unlike the `eh_` credential: it is a bearer key made for another machine, and it travels over TLS like every `ek_` key. Its request budget and tool caps are counted by the key id, and `manager_respond` also by the holder, sharing the per-starter cap with the holder's harness sessions.

**Whose it is.** It has no session here, so it acts as the seat's holder, with the holder's reach (Frank's decision D-4c33c7141a18: the key is general, with the reach of the agent the harness runs as; a harness is trusted and not contained). It never passes for the holder, and each mark is set by the server: `manager_respond` reaches the holder's own chat as `remote_peer` from `mcp:seat:<key id>`, named `<harness> on <machine> (seat of <holder>)`, a shape the steering gate keeps out of an owner turn as it does a harness session's (`isHarnessSessionPeerId`), and that no API key id has, so the owner switch never applies; a `journal` entry is the holder's, in its branch and division, with `who` naming the harness, the machine and the key (`<harness> on <machine> (seat of <holder's who>, key <id>)`), so the note keeps its whole length; a `teammate_send` message is the holder's, within the holder's tree, with origin `remote`, its text led by `[From <harness> on <machine> (seat of <holder>), on its seat key <id>]`, and its retry key scoped to the seat. `lock` holds and releases the holder's claims and nothing else, with no `break`; the seat itself is one of them, so releasing it ends the key. `context_search` searches as the seat row's agent, in the holder's session and project, never as an agent or session the request names.

**How long.** Every tool asks the seat-key gate again at its call (`apiKeyStandsForRequest`), so a seat released, timed out or broken, a halted holder, the switch turned off or the key revoked refuses the next tool, between requests or during a long one, with no second lifetime rule. The server's instructions say the five tools and that the harness reports to the session holding its seat (`seatInstructions`). The `seat_key` answers carry the URL and the header ([machines](machines.md#the-seats-key-on-the-mcp)).

The tests are `mcp-server/http-route.seat-key.test.ts` (over real HTTP with real seat keys: from another host, the tools, the journal's `who`, the report's speaker, another session's lock, a released seat, an ended key not counted, the keys refused, `eh_` still loopback only, and `context_search`'s agent, session, forced pointers and refused actions) and `mcp-server/seat-actor.test.ts`.

## setup and the Player One skill

`setup` (`runtime/src/mcp-server/tools/setup.ts`) is open to every key and calls no runtime method. It answers who the harness is (the key's name, its contact handle, its scopes, whether it acts as the operator), what it may and may not do in plain words, its tools, the installation's address and Player One version, and the Player One skill: name, version, a short sha-256, where each harness keeps skills, and the text. The harness writes the file; the server writes nothing on the client.

The skill ships once, as `runtime/assets/docs/mcp-harness/SKILL.md`. Read it there; it is not repeated here. Its version is `metadata.version` in its own front matter and nowhere else, so a saved copy carries its version.

Keeping it current:

- The server's `instructions`, sent on connect (`runtime/src/mcp-server/instructions.ts`), name the current version and ask the harness to call `setup` again when its saved copy differs. Checking is optional: nothing refuses or degrades a harness with an older copy.
- `runtime/src/mcp-server/harness-skill.test.ts` pins the pair (version, sha-256), so the text cannot change without the version moving: change the skill, bump `metadata.version`, update the pin.
- The UI keeps a byte-identical copy at `ui/src/lib/player-one-harness-skill.md` for the MCP page's download, pinned by `runtime/src/mcp-server/harness.ui-parity.test.ts` together with the page's tool list and the skill locations.

## Limits and errors

Every number is in one block, `MCP_BUDGET` in `runtime/src/mcp-server/budget.ts`, pinned by its test.

| Limit | Value |
|---|---|
| Request body | 1 MB |
| Failed authentications per address | 10 a minute, then a one-minute lockout (loopback not exempt) |
| Requests per key | 120 a minute, every POST |
| Tool calls per key | `chat_start` 20, `chat_send` 20, `notify_operator` 10, `memory_search` 30 a minute |
| Rows per read | `chats_list` 50, `chat_read` 100 (64 KB), `decisions_list` 50, `inbox` 50 (64 KB) |
| One text | 4,000 characters, cut and marked as cut |

HTTP refusals come before the MCP server is loaded:

| Status | When |
|---|---|
| 401 | Missing, unknown, revoked or expired key, a model-only key, or the installation's shared credential. One identical answer for all of them. |
| 405 | GET or DELETE. |
| 413 | Body over 1 MB. |
| 429 | Over a budget, with `Retry-After`. |

A tool that fails answers `isError: true` with a structured `{ code, message }`. The codes are `not_found`, `invalid_argument`, `unavailable` and `missing_scope`. A runtime refusal maps onto them: a tool code passes through, `INVALID_REQUEST` becomes `invalid_argument` and anything else `unavailable`, with the refusal's own message. Any other throw is logged and answered `unavailable` without its text.

Known gaps at the time of writing:

- A turn bound to another channel (Telegram, say) is refused a send to `mcp` by the cross-context message policy unless `tools.message.crossContext.allowAcrossProviders` is set.
- An agent's chat with a harness is not in the sidebar until a run writes in it, because the delivery mirror writes no chat-catalogue row.
- The `message` tool does not check the target against live keys: a send to a revoked or mistyped key id succeeds and nobody reads it.

## Tests

`runtime/test/mcp/harness-journey.e2e.test.ts` drives one full-boot installation with the real MCP SDK client and the scripted `player-one-test-harness` provider: a key made through `apikeys.create`, the tool list and `setup`, `agents_list`, a chat started and answered, a decision answered by the harness, an agent's `message` send read from the inbox and answered with `chat_send`, and a revoked key refused with 401. Unit coverage sits beside each part: `runtime/src/mcp-server/http-route.test.ts` (who gets in, what they see, the limits), `runtime/src/gateway/server-methods/inbox.test.ts`, and `runtime/src/gateway/server-methods/chat.harness-dispatch.test.ts`. For a harness session Player One started, the tests are `mcp-server/harness-session/credential.test.ts` and `standing.test.ts`, `mcp-server/http-route.harness-session.test.ts`, `gateway/server-methods/chat.harness-session-report.test.ts` (end to end through the real queue), `acp/control-plane/manager.harness-mcp.test.ts` (its life), and in the acpx plugin `runtime.player-one-mcp.test.ts`, `runtime-internals/mcp-proxy.test.ts` and `runtime-internals/mcp-bridge.test.ts` (the environment, the socket and the bridge, never a command line or the harness's MCP list).

## Related

- [Auth, devices and API keys](../runtime/auth.md)
- [Coding harness](coding-harness.md)
- [Channels and communication](channels.md)
- [Sessions and chat history](../runtime/sessions.md)
- [RPC methods](../reference/rpc-methods.md)
- [UI routes](../reference/ui-routes.md)
