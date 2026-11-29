# Sidekick companion

Sidekick is the native desktop companion that pairs a customer's Windows PC or Mac with their installation and gives agents locally gated access to it. Player One keeps the models, sessions, tools and memory; the companion supplies observation and action on the machine, behind a mode gate its owner controls. It lives in its own repository (`sidekick`), and the gateway and web-UI halves it needs live in this one. The customer-facing description is [Sidekick](https://1p.dev/docs/parts/sidekick/); the plan of record and its rulings are under `private-repo/1p/plans/sidekick/`.

## Shape

- **Two native shells, one core.** A C# WinUI 3 shell on Windows and a Swift AppKit shell on macOS own what the person and the OS touch: the tray or menu bar, the companion window, credential storage (Credential Manager, the Keychain), web views for chat, prompts. A shared Rust core, reached through UniFFI-generated bindings, owns everything on the wire and everything security-relevant: the gateway client (Ed25519 device identity, the v3 handshake, per-device tokens, reconnect, revocation), enrolment, the mode gate, the persistent shell, the file verbs and the bridge to a desktop driver helper that runs as a child process. The shells never talk to the driver.
- **A node, not an operator.** The companion connects with the `node` role and no operator scopes, so its credential cannot call operator methods. Chat windows host the ordinary web client on the compact presentation, which pairs as its own operator device.
- **Outbound only.** The companion opens one WebSocket to the public gateway, port 443, and everything flows over it. No inbound listener, no tunnel.

## Sign-in and pairing

Enrolment is the installation's normal login, in the person's own browser. The companion starts a loopback listener, generates a state nonce and a PKCE verifier, and opens `/connect-device` on the instance with the challenge and the loopback redirect ([UI routes](../reference/ui-routes.md)). Behind the normal login the page asks to connect the named computer; on approval the runtime issues a one-time code (`POST /api/auth/device-code`, five-minute expiry, three attempts) and redirects to the loopback, and the companion exchanges code and verifier (`POST /api/auth/device-exchange`) for a node-role bootstrap token, an operator-role bootstrap for the first chat window, and the gateway URL. The node bootstrap is redeemed on connect and auto-approved as the web UI's is; the device token the gateway issues is what the companion presents from then on. The bootstrap profiles are the two constant profiles in `runtime/src/gateway/player-one-auth-service.ts`, named by a `role` parameter on login and refresh ([auth](../runtime/auth.md)).

Signing out asks the instance to forget the device through `node.unpair.self`, then forgets the local credentials; the device key is kept so the same computer pairs again as the same device.

## The access contract

`runtime/src/infra/sidekick-contract.ts` is the one owner of what a companion is and may be sent, and the companion pins a literal copy of it in its own tests. Four modes on the wire, `off`, `observe`, `control` (Change things) and `full-access`, and four tools, `screen`, `act`, `shell` and `files`, each with its verbs:

| Tool | Verbs | Lowest mode |
|---|---|---|
| screen | `screen.displays`, `screen.capture`, `windows.list`, `ui.snapshot`, `ui.verify` | observe |
| act | `input.click`, `input.type`, `input.key`, `input.scroll`, `input.drag` | control |
| shell | `shell.run`, `shell.close` | control (Run commands ticked) or full-access |
| shell | `process.stream.open`, `process.stream.write`, `process.stream.close`, `process.stream.kill`, `process.stream.key.put`, `process.stream.key.remove` | full-access only |
| files | `fs.list`, `fs.stat`, `fs.read`, `fs.write` (`fs.write` needs control) | observe |

The companion advertises every verb whatever its mode, since a connect frame's command list cannot change, and its local gate does the refusing: `SIDEKICK_MODE_REFUSED` names the mode to choose, `SIDEKICK_TOOL_NOT_GRANTED` names the box to tick. The mode, the ticks and the folder grants ride in the connect frame's capabilities (`sidekick.mode:`, `sidekick.tool:`, `sidekick.files:<r|rw>:<label>`), and the gateway renders them as one standing line per reachable computer, `[Sidekick on <computer>: Change things: screen, act, files (Documents rw)]`, never enforced on the gateway side. A chat reads the lines in its transcript, not in its prompt: each is a typed `sidekick-mode-changed` system entry (hidden in the chat UI, rollup key `sidekick-mode:<nodeId>`) written only when it changes for that chat, on its first turn and then on a connect, a disconnect or a change of access (`infra/sidekick-session-lines.ts`, #810). The prompt build decides which turns get them (`agents/prompt/sidekick-lines.ts`): only a turn the operator-device decider lets reach the operator's computers (`agents/tools/policy/operator-devices.ts`, the rule exec, the nodes tool and the browser tool obey: no hosted chat or helper of one, no agent without local access, no channel sender or phone caller who is not the owner, and no work any of those passed on through a team-chat message, a helper chat, a coding-harness session or a job they created) and whose tools include one that reaches them, never a voice turn, and never a turn that gets the operator's name only (`withholdsOperatorFacts`). A turn that may not reach them does not read the entries about them its chat already holds either: the runner leaves them out of that turn's model context (`sidekickEntriesHiddenFrom`), which also covers a stranger calling a phone line bound to the operator's chat. The runner writes them through the live session ahead of the turn's own input, so the operator's message stays the newest thing the model reads (#789). A mode change, a disconnect and a reconnect also land one entry at once in the sessions that were using that computer, carrying the new line, so their next turn writes nothing more. On a desktop platform every node tool is enabled at the gateway. The companion's mode is the gate for what an agent may do there; the operator-device decider is the gate for whose turn may ask, and it refuses exec on a node, the nodes tool and the browser tool's node targets before anything reaches the companion.

## Commands, screenshots and files

- **Commands** use the ordinary `exec` tool with `host: "node"`, routed by `tools.exec.nodeHost` ([configuration](../reference/configuration.md)), to the companion's `shell.run`: one persistent shell per chat session key on the computer (PowerShell 7 or Windows PowerShell; the login shell on a Mac), a sentinel protocol that recovers exit code, stdout, stderr and working directory per command, and a 30-minute idle timeout the result reports. Vault references the agent holds a grant for are resolved on the gateway, sent with the command, substituted on the computer immediately before spawn, and scrubbed from the returned output by exact match. Output has three separate limits: a wire clamp the computer is told, a shown budget in the result with stderr guaranteed a share, and a retention budget pageable through the `process` tool for 30 minutes; the truncation marker says which cut it.
- **Process streams** carry one process's stdin and stdout over the same WebSocket, as an ssh channel does, which is how the ACP client runs a coding harness on a paired computer (`runtime/src/acp/harness-client/transport-sidekick.ts`; plan "Harness agents", decisions 10 and 11). Full access only, with `sidekick.process:stream` in the caps saying the build carries them, so an older Sidekick is refused before anything is sent. The gateway names the stream and registers it (`infra/node-process-streams.ts`) before `process.stream.open`, because output can beat the answer; output returns as ordered `process.stream.output` node events and a last `process.stream.exit`, a seq per event so a resend is dropped and a gap ends the stream. Input goes one write at a time from the acknowledged offset (`infra/node-process-stream-input.ts`), so a write retried after a drop lands once. The computer ends a stream nobody renews for 90 seconds; the gateway renews every 20 seconds, waits out a drop for 60 (`infra/node-process-stream-call.ts`), and answers an event for a stream it does not hold with `SIDEKICK_STREAM_UNKNOWN` in `details.code`, which ends that stream there. Only the gateway's own harness client sends these verbs, in process (`gateway/sidekick-transport-deps.ts` wires the node registry and the node command policy, `denyCommands` included, read on every call); `node.invoke` refuses them, because through it any operator client or an agent's `nodes` tool could write into a harness's input or put a key given a stream's id, and logs name a stream by a tag, never its id. The gateway holds at most 4 MiB of a stream's output for a reader that is behind and holds one event at a time; a computer that does not wait ends its own stream, and the gateway tells the computer to end the process whenever it gives a stream up on its side. A drop below Full access, Pause all access and unpairing end every stream on the computer. A Vault key used as a file reaches a harness there as a key file: `putKey` (`process.stream.key.put`) has the computer write it owner-only in the stream's own folder and answers its path, and `removeKey` takes it away when its grant is withdrawn; the computer removes a stream's keys when it ends and every key when the connection drops, and sweeps its key folder after a crash (plan decision 14). The wire is `infra/sidekick-process-stream.ts`; the companion's statement of it is the "Process streams" section of the Sidekick repository's `core/README.md`.
- **Screenshots and input** are actions of the `oc_nodes` tool (`screen_capture`, `displays`, `windows`, `ui_snapshot`, `input_*`, `ui_verify`) over the same node invoke path; a capture reaches the model through the media path rather than as text. On Windows the companion drives them through a pinned build of the Cua driver's tool layer in a helper process; an input action reports Cua's own account of delivery, and only a value read back through the accessibility tree counts as proven, which is why the tools tell the agent to verify rather than repeat.
- **Files** are the `fs_*` actions of the same tool, enforced on the computer: every path is resolved to its real location before the root check, links cannot escape a granted folder, and Observe only applies every grant read-only.

`instance.overview` is the one gateway method both roles may call ([RPC methods](../reference/rpc-methods.md)); the companion draws its connection page from it and keeps it live from the events the gateway already pushes.

## Chat windows

A chat window is the web client on `/chat/<agentId>?presentation=compact&surface=sidekick-desktop&os=..&osVersion=..&device=..&app=..&appVersion=..` in a native web view with one persistent profile per connection. The operator bootstrap from sign-in is handed over once, through a script that merges it into the web client's own stored settings before the first document runs, never through the URL; the window reports itself on the session through surface presence, so the agent's standing line names the window and the computer. The compact presentation is the one route the Control UI allows to be framed, and only for origins an operator lists.

## The side panel

The companion's main surface is a page the instance serves, drawn in one web view the shell holds at the screen edge (`private-repo/1p/plans/sidekick/sections/24-side-panel.md`): `/sidekick` opens on the last-used agent, `/sidekick/<agentId>` on that agent's chats, `/sidekick/<agentId>/<sessionId>` on one chat, each with `presentation=sidebar` and the same surface and environment identifiers a compact window carries. The page is the site's own components around the ordinary chat (agent picker, project picker, the sidebar's session index and pins, the agent usage ranking behind the header chips) and adds no gateway call; the chat is not forked, since `chat-routes.ts` owns both bases and a panel URL parses as the chat route it is. The panel's web view is allowed exactly one destination, its own page: every other navigation and every new-window request goes to the default browser, and a preview is a window of its own on `/sidekick/view` with `presentation=viewer`, whose query carries a workspace reference or an image source and a name, never a signed URL, so the panel can open it synchronously from the click. The pin is the page's state, mirrored into the URL fragment as `#pinned`, which both shells watch; the header is marked as the window's drag region and the shell runs the move. Text inside the chat reads at the desktop's 13 px through one custom property scoped to the panel. A managed browser session (`preview_url`, the url-preview pane) opens the same viewer window with `kind=url`, which renders the site's URL pane with its floating controls, so a login handoff from the panel is visible; a page the runtime found cannot be framed goes to the default browser. Under All projects the footer's New chat is disabled with a notice and the header mark opens the same notice, because a chat belongs to one project; leaving a blank chat restores All projects, and a scope change that drops the open agent moves the panel to the scope's first agent. The chat list is the sidebar's own component, so the cog filter, the team rows and the stand-in parent row come with it.

Two facts about the machine ride the connect frame beside `platform` and `displayName`, descriptive only and outside the device-auth signature: `client.hardware`, one phrase of at most 64 characters (`MacBook Air (Mac15,12), Apple M3, 16 GB`), which also joins the surface identifiers so the agent's standing line ends with it; and `client.machineId`, a SHA-256 of the platform's own machine identifier, which is what lets the Devices page recognise a reinstall as the same computer and offer to replace the old pairing rather than list it twice. The Devices page (`/admin/devices`) approves pending pairings (`device.pair.approve` with `replace`), forgets a device (it may pair again as the same identity) or revokes it (a permanent denylist), renames, and sweeps stale rows; [auth](../runtime/auth.md) has the two verbs.

## The browser extension

A Chromium extension (Chrome, Brave, Edge; `browser/chromium/` in the Sidekick repository, published through the Chrome Web Store) is a second Sidekick surface that pairs the browser rather than the computer: a `node` whose commands are `browser.proxy`, the runtime's browser route contract, and `browser.cdp`, the DevTools protocol relayed. It has three modes, `off`, `observe` and `control`, and three tools, `page`, `act` and `tabs` (`SIDEKICK_BROWSER_TOOLS` in `runtime/src/infra/sidekick-contract.ts`), with `tabs` off in every preset; its standing line reads `Sidekick in <browser>`. It signs in through `/connect-device` as a companion does, in an ordinary tab that the instance sends back to its own page with the code ([auth](../runtime/auth.md)).

Its side panel frames `/sidekick` for the extension ids in `runtime/src/infra/sidekick-extension-ids.ts` (the store's and the unpacked build's), which the gateway's `frame-ancestors` and the page's message filter both read. `scripts/sync-sidekick-extension-ids.mjs` writes the UI's copy, and an id missing there leaves the panel blank with nothing logged. The page and the extension talk across the frame (`ui/src/lib/sidekick-frame.ts`, one contract with the extension's `shared/frame.ts`): the sign-in seed; `sidekick:close-panel` from the header's close (no pin is offered); the path the page is on (`sidekick:chat-here`), which the extension files per tab id in `chrome.storage.session` and hands back on a tab switch (`sidekick:show-chat`, where `null` means an unseen tab, so stay); and the tab in front, host and title only (`sidekick:front-tab`), which rides surface presence so the standing line says `looking at <title> (<host>)`.

An agent reaches the extension only by naming it: every `oc_browser` call that touches a page or a tab names its browser, `node` with the name on its standing line, and a call that names none is refused before anything runs with the browsers it could name (`runtime/src/agents/tools/browser-tool.targets.ts`, 1p-dev/arc#101). Paired devices have unique names, so that name is always enough: of two devices that would show one name, the one in use keeps it and the other is numbered, `Brave on Windows (2)`, by the pairing store (`runtime/src/infra/paired-device-names.ts`, applied in `runtime/src/infra/device-pairing.ts` at pairing and at a connect, at boot for older duplicates, and once by the migration `2026-11-18-paired-device-names-in-use`). A name moves only off a device that is not connected and is stale, so two live browsers never swap names, and a name given by hand is never renamed. An extension cannot read its computer's name, so two Braves on Windows on different computers differ by the number until somebody names them. Each attach carries `chat`, sixteen hex characters of a digest of the session key (`runtime/src/infra/sidekick-chat-token.ts`), so the extension keeps a tab per chat and a new chat starts in the tab in front.

## Push notifications for the phone apps

Sidekick iOS and Sidekick Android are chat clients (`player-one-ios`, `player-one-android`), signed in as [the auth page describes](../runtime/auth.md#browser-sign-in-for-a-companion). When the app is closed, the instance tells the phone about two things through Apple's and Google's push services: an agent's reply in a chat nobody is looking at, and an operator request or an urgent notice. The code is `runtime/src/push/` (what is sent and when), `runtime/src/infra/push-*.ts` (the registrations and the two providers) and `runtime/src/gateway/server-push.ts` (the gateway's wiring).

### What the apps send

Three operator-role methods, each needing `operator.write` and each acting on the calling connection's own paired device and no other. All three are in the hello frame's `features.methods`, so an app on an older instance can tell they are missing.

| Method | Params | Answer |
| --- | --- | --- |
| `push.register` | `{ token, kind, appId, deviceName?, locale?, preview?, voip? }` | `{ registered: true }` |
| `push.unregister` | `{ token }` | `{ unregistered: boolean }` |
| `push.selfTest` | `{}` | `{ results: [{ kind, appId, ok, transport?, status?, reason? }] }` |
| `push.declineCall` | `{ chatId, callId, missed? }` | `{ recorded: boolean }` |

`kind` is `apns` (Apple's production service), `apns-sandbox` or `fcm`. `appId` is `playerone.sidekick`, the id of both the iOS and the Android app and also the APNs topic; the table of apps and the kinds each takes is `runtime/src/infra/push-apps.ts`, and an app id that is not there, or a kind the app does not take, is refused. An APNs token is 32 to 512 hex characters and is stored lower-cased; an FCM token is 16 to 4096 printable characters with no spaces. The schemas refuse unknown properties, so a field added later has to be added here first.

A registration binds the token to the paired device and to the person signed in there (the device's browser session, else the person who approved its sign-in; null when the instance cannot tell). Registering the same token again updates it. A device holds one token per kind and app, so a new token replaces the old one, and a token belongs to one device, so a reinstalled phone takes its token from its old row. `push.unregister` answers false for a token the calling device does not hold. `push.register` succeeds whether or not the instance can send. A connection with no paired device is refused.

`push.selfTest` sends a test notification to every token the calling device registered and waits for the providers' answers, for a "Send a test notification" button. `reason` is the provider's own word for a refusal, or `not-configured` when the instance has no provider for that kind. The older `push.test` is for a paired node's own APNs registration and takes a `nodeId`.

The registrations are in `devices/push-registrations.json` under the state directory, mode 0600, beside the pairing records (`runtime/src/infra/push-registrations.ts`). A registration goes when its device is removed, forgotten, swept as stale or retired by a reinstall, when either of its device tokens is revoked (`runtime/src/infra/device-pairing.ts` removes it in the same call that changes the pairing), and when Apple or Google says the token is gone: APNs 410 or `Unregistered`, APNs 400 `BadDeviceToken`, FCM `UNREGISTERED` or 404.

### What is sent

Every notification carries the custom fields a tap needs: `instance`, this instance's public origin (left out when none is configured); `chatId`, the chat's session key; `requestId`, for an operator request; and `kind`, one of `reply`, `request`, `notice` and `test`.

On APNs the payload is `aps.alert.title` and `aps.alert.body`, `aps.sound` `default`, `aps.thread-id` the chat (or `requests` for a request from no chat), `aps.badge` the number of the person's chats with an unread reply when it is above zero, and the custom fields beside `aps`. The request carries `apns-push-type: alert`, priority 10, an `apns-collapse-id` and an expiry a day ahead, so Apple keeps it for a phone that is off.

On FCM it is an HTTP v1 message with a `notification` (title, body), `data` holding the custom fields as strings, and `android` with `collapse_key`, `priority` `HIGH`, a `ttl` of a day and a `notification` naming the channel and a `tag`. The channel id is `messages` for a reply and a test, `requests` for a request and a notice; the app creates both.

The collapse id (and the Android tag) is a digest: one per chat for replies, so a later reply replaces an earlier one on the phone, and one per request. There is one notification per finished reply; nothing is batched on the server.

### Privacy

A notification passes through Apple's or Google's servers, which the instance does not control, so by default it carries no message text. The title is the agent's name (the product's name for a request from no agent), and the body is a fixed line: "New message", "Needs your answer", "New notice" or "Test notification". The chat's title is never used, since it is usually the first line somebody typed.

The body carries text only when both of these hold: the registration asked (`preview: true`) and the instance allows it (`gateway.push.allowPreviews`, off unless set). Then it is the first line of the reply, or of the request's question, as plain text: code blocks are left out, markdown is taken off, and it is cut to 140 characters. The source is the reply's own prose or the question a request was raised with, so tool output, a card and a request's context never reach a preview. No token and no message text is logged.

### When a reply notifies

The chat `final` event calls `onChatReplyFinal` (`runtime/src/gateway/server-chat.ts`) for a reply that has text; a run the person stopped never sends that event with text, and one cut by a shutdown says so. `decideReplyPush` (`runtime/src/push/reply-decision.ts`) then refuses, in order: a reply with no text; a stopped run; any chat that is not a person's own (a helper, a scheduled run, a flow run, an API chat: when one of those needs the person it asks through the operator channel); a chat on a channel such as Telegram or WhatsApp, which the channel itself answers; a chat another instance started (a shared or team room, `participantCount` above zero in the catalogue), where the reply answers somebody on the other side; and a chat with a live voice call.

After that it asks who is looking. A reader is a live connection of a chat client (the web UI, a Sidekick chat window, a phone app) that is subscribed to the chat's messages (`sessions.messages.open` or `.subscribe`). A phone is skipped when its own connection is a reader, when a connection of the same person is, and when a reader's person cannot be named (a gateway without sign-in, a connection with no device): a notification for a reply already on somebody's screen is the worse mistake. The surface-presence registry is not asked, because it outlives a closed tab by five minutes. A phone app has to unsubscribe or close its socket when it leaves the foreground, or it counts as reading. A browser tab left open on the chat counts as reading too.

### When a request notifies

The phone is the operator channel's `push` channel; [the channels page](channels.md#the-operator-channel) has the urgency rule. A request goes to every registered phone whoever is reading, with `requestId` and, when a chat asked, `chatId`. The answer comes back through `operator.respondToRequest`, as an in-app answer does; the channel has no reply path of its own.

### Never on the chat path

`replyFinished` and the operator adapter only queue. The work runs on the shared request gate (`runtime/src/push/outbox.ts`): two at a time, at most 100 waiting, each cut off after 15 seconds. A full queue drops new work, and a drop, a timeout, a thrown send and a provider's refusal are each counted and logged (`push-dropped`, `push-timed-out`, `push-failed`, `push-refused`). A finished run is remembered for ten minutes so a repeated `final` cannot notify twice.

### Configuration

Each provider is used directly when the instance holds its credential, else through a relay when a relay address is set, else not at all. The gateway logs one line at start (`[push] phone notification providers`, event `push-providers`) saying which way each goes (`direct`, `relay` or `off`) and why one is off. Credentials are read from the environment only, as the APNs key always was; nothing here is in the Vault.

| Setting | For |
| --- | --- |
| `PLAYER_ONE_APNS_TEAM_ID`, `PLAYER_ONE_APNS_KEY_ID`, and `PLAYER_ONE_APNS_PRIVATE_KEY_P8` (or `PLAYER_ONE_APNS_PRIVATE_KEY`, or `PLAYER_ONE_APNS_PRIVATE_KEY_PATH`) | APNs, direct: the team, the key id and the `.p8` signing key |
| `PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON` or `PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH` | FCM, direct: the Firebase service account, inline or as a file |
| `PLAYER_ONE_APNS_RELAY_BASE_URL` or `gateway.push.apns.relay.baseUrl`; `PLAYER_ONE_APNS_RELAY_TIMEOUT_MS` or `gateway.push.apns.relay.timeoutMs` | APNs through a relay |
| `PLAYER_ONE_FCM_RELAY_BASE_URL` or `gateway.push.fcm.relay.baseUrl`; `PLAYER_ONE_FCM_RELAY_TIMEOUT_MS` or `gateway.push.fcm.relay.timeoutMs` | FCM through a relay |
| `PLAYER_ONE_PUSH_RELAY_TOKEN` | The credential both relays know this instance by |
| `PLAYER_ONE_APNS_RELAY_ALLOW_HTTP`, `PLAYER_ONE_FCM_RELAY_ALLOW_HTTP` | Plain `http` to a relay on loopback, for development |
| `gateway.push.allowPreviews` | Message previews, off unless `true` |

For FCM direct, the service account signs an RS256 assertion (`node:crypto`, no dependency), trades it at the account's `token_uri` for an access token with the `firebase.messaging` scope, and keeps the token until a minute before it lapses (`runtime/src/infra/push-fcm.ts`). APNs direct goes through the sender the paired nodes already use (`runtime/src/infra/push-apns.ts`).

### The relay contract

A hosted instance holds neither Apple's key nor Google's, so it sends through a relay the platform runs. Both sends are a `POST` of JSON to a path under the relay's base URL, with the same headers:

- `Authorization: Bearer <PLAYER_ONE_PUSH_RELAY_TOKEN>`, left out when the instance was given none. This is how the relay knows which instance is asking.
- `x-openclaw-gateway-device-id`, `x-openclaw-gateway-signed-at-ms` and `x-openclaw-gateway-signature`: the gateway's device id, the time of signing in milliseconds, and an Ed25519 signature, base64url, over the four lines `openclaw-relay-send-v1`, the device id, the time and the exact body. The device id is the SHA-256 of the gateway's raw public key, so a relay that has been given the key can verify the signature; the names are the ones the node relay send has always used (`runtime/src/canon/legacy-names.ts`).

`POST /v1/push/send`, for APNs with the phone's own token:

```json
{
  "token": "<hex device token>",
  "topic": "playerone.sidekick",
  "environment": "production",
  "pushType": "alert",
  "priority": 10,
  "collapseId": "<32 hex characters>",
  "expiresAtSec": 1700086400,
  "payload": { "aps": { "alert": { "title": "Ready", "body": "New message" }, "sound": "default", "thread-id": "<chatId>" }, "instance": "https://arc.example.com", "chatId": "<chatId>", "kind": "reply" }
}
```

`environment` is `production` or `sandbox`. The relay sends `payload` as the APNs body to `/3/device/<token>` with `apns-topic`, `apns-push-type`, `apns-priority`, `apns-collapse-id` and `apns-expiration` from the fields beside it. This is the path and the signature of the node relay send, whose body names a `relayHandle` where this one names `token`, `topic` and `environment`; a relay tells the two apart by which is present.

`POST /v1/push/fcm/send`, for FCM:

```json
{ "message": { "token": "<registration token>", "notification": { "title": "Ready", "body": "New message" }, "data": { "instance": "https://arc.example.com", "chatId": "<chatId>", "kind": "reply" }, "android": { "collapse_key": "<id>", "priority": "HIGH", "ttl": "86400s", "notification": { "channel_id": "messages", "tag": "<id>" } } } }
```

`message` is the whole HTTP v1 message; the relay posts `{ "message": ... }` unchanged to `projects/<its project>/messages:send` with its own access token.

Both answer with JSON: `{ "ok": boolean, "status": number, "reason"?: string }`, plus `apnsId` or `messageName` on success. `status` is the provider's HTTP status and `reason` the provider's own reason (`Unregistered`, `BadDeviceToken`, `UNREGISTERED`), passed on unchanged, because the instance drops a registration on them. A field left out is read from the relay's own HTTP status. A redirect is never followed, and each send waits at most the configured timeout, 10 seconds by default.

### Incoming calls

An agent can ring the person's phone like a phone call, even locked; answering starts the phone's existing voice call with that agent on that chat (`voice.session.start`). The one way in is `ringUser({ userId?, chatId, agentId?, reason, reasonInChat?, source })` in `runtime/src/push/incoming-call.ts`, which the instance's notification system can call as a `call` channel. It writes the reason into the chat as a system notice first (unless the caller says it is already there), then sends, in parallel:

- to every iPhone that registered a PushKit VoIP token (`push.register` with `voip: true`, APNs only, kept in `devices/push-voip-tokens.json` apart from the phone's own token and removed with its pairing): an APNs push with `apns-push-type: voip` on the topic `playerone.sidekick.voip`, priority 10, expiring after 30 seconds, no `aps` and no collapse id. Through the relay it is the same `POST /v1/push/send` with `"pushType": "voip"` and that topic, which the relay must accept;
- to every Android phone's own FCM token: a data-only message with `android.priority` `HIGH` and a `ttl` of `30s`.

Both carry `kind: "call"`, `instance`, `chatId`, `callId`, `agentId`, `agentName`, and `reason` only when the phone asked for previews and `gateway.push.allowPreviews` is on (its first line, as for any push). With `userId`, only that person's phones and those whose person the instance could not tell are rung. The phones ring for 30 seconds. The phone says a decline or a ring that ran out with `push.declineCall { chatId, callId, missed? }`, which writes it into the chat for a call this instance remembers ringing (ten minutes).

Agents ring with `call_user { reason }` (`agents/tools/call-user-tool.ts`), loadable by every active agent and never force-loaded: it names no person or phone, rings on the calling chat when it is the person's own chat here and otherwise on the agent's main chat, is refused to a sandboxed, remote-peer or outside turn (`inside-turn.ts`), and is held to one ring per chat a minute and ten an hour. An operator rings with `push.ringUser { chatId, reason, agentId? }` (a paired caller rings its own person), which is also the way to try a ring: `player-one gateway call push.ringUser --params '{"chatId":"agent:main:main","reason":"Test ring"}'`.

### Not proven

No Apple or Google credential was available when this was built, so delivery to a real phone, through APNs, FCM or a relay, has not been seen. Every send is tested against a stand-in for the provider. The relay does not exist yet; its contract above is what the instance sends.

## The phone apps as nodes

Sidekick iOS and Sidekick Android connect a second time under the device they paired as a chat client, in role `node`, so an agent can ask the phone for four kinds of thing: photos (`photos.latest`, or `photos.pick` for one the person picks), a document the person picks (`documents.pick`), the location once (`location.get`) and the calendar's upcoming events (`calendar.events`). That is the whole iOS and Android allowlist (`PHONE_NODE_COMMANDS` in `runtime/src/gateway/node-command-policy.ts`); contacts, messages, the call log, reminders, motion, notifications, the camera and the canvas stay refused on a phone whatever it declares, unless an operator adds a verb through `gateway.nodes.allowCommands`.

- **Pairing.** The phone asks for a node token on its chat connection (`device.token.rotate`, role `node`, no scopes) and connects with it. Its pairing gains the node role without a second approval, because the phone holds `operator.pairing` and could approve the request itself (`isPhoneNodeRoleUpgrade` in `server/ws-connection/connect-policy.ts`: the node role only, only for `player-one-ios` and `player-one-android`, only with a device token, only on a device already paired as an operator with pairing or admin scope). An instance without this asks for the approval and the phone gives it from its chat connection.
- **The phone is the gate.** Every kind is off on the phone until the person allows it there (Off, Ask every time, Allowed), and a kind that is off answers `NOT_ALLOWED: not allowed on this phone ...`. The `nodes` tool's phone actions (`photos_latest`, `photos_pick`, `documents_pick`, `location_get`, `calendar_events`) say who asked (`requestedBy: { agentId, agentName }`) and why (`reason`, from the model), which the phone shows when it asks and keeps in its log, and give the phone two minutes to answer so the person has time to decide (`agents/tools/nodes-tool.phone.ts`).

## Where the pieces are

- Runtime: `runtime/src/infra/sidekick-contract.ts`, `sidekick-mode.ts`, `sidekick-node-prompt.ts`, `sidekick-process-stream.ts` and the `node-process-stream*.ts` it is carried by; `runtime/src/gateway/sidekick-mode-entry.ts`, `player-one-auth-http.ts`, `server-methods/nodes.ts`; `runtime/src/agents/bash-tools.exec-host-node*.ts`, `bash-tools.exec-node-output.ts`, `tools/nodes-tool*.ts`, `nodes-screen-capture.ts`, `nodes-control.ts`, `nodes-files.ts`.
- Web UI: `ui/src/lib/presentation.ts`, `ui/src/pages/ConnectDevice.tsx`, `ui/src/lib/device-connect.ts`; the panel in `ui/src/pages/SidekickPanel.tsx`, `ui/src/pages/SidekickView.tsx`, `ui/src/components/sidekick/` and `ui/src/lib/sidekick-panel.ts`, with `ui/src/lib/sidekick-frame.ts`, `ui/src/lib/sidekick-frontTab.ts` and `ui/src/components/sidekick/SidekickFrameBridge.tsx` for the extension's frame, with the routes in `ui/src/lib/chat-routes.ts`; the Devices page in `ui/src/pages/Devices.tsx`.
- Skills the agents use: `sidekick-router` and its children `sidekick-use`, `sidekick-setup`, `sidekick-troubleshoot`, `sidekick-browser-debugging` (their own Chrome or Brave over remote debugging, not recommended; a child of `sidekick-use`), `ui-sidekick-app` (the companion's own UI), `ui-sidekick-panel` (the side panel and chat windows) and `ui-sidekick-browser-panel` (the extension's own panel); `ui-devices` for the Devices page.
- Phone notifications: `runtime/src/push/` (`service.ts`, `reply-decision.ts`, `notification.ts`, `providers.ts`, `outbox.ts`), `runtime/src/infra/push-apps.ts`, `push-registrations.ts`, `push-fcm.ts`, `push-fcm.relay.ts`, `push-apns.ts`, `push-apns.relay.ts`, `runtime/src/gateway/server-push.ts`, `server-methods/push-registrations.ts`, and `runtime/src/channels/operator/push-routing.ts` with `adapters/push.ts`.
- Companion: the `sidekick` repository (`core/` for the Rust workspace and its README, which is the wire contract's companion-side statement; `windows/`; `macos/`).
