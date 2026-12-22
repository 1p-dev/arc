# Sidekick: the live probes became a tracked suite (2026-09-06)

The four one-off probes run against dev-host and the operator's PC on 2026-09-06 are now `scripts/probes/sidekick/`, a repeatable suite with named probes, preconditions, assertions and cleanup. Operator ruling: keep them in the repo as a live suite. Nothing is deployed; the branch is `lane/sidekick-live-probes`.

## What it is

`node scripts/probes/sidekick/run.mjs --target dev-host --probes documents,screenshot` sends one operator message per probe to agent `main`, waits for the turn, reads the transcript back, asserts on what the agent DID, trashes the session, and prints a table of probe, result, duration and transcript path. Exit 1 on a FAIL, 2 when it could not read its answer.

Probes: `documents` (exec host=node, the result names the computer), `screenshot` (screen_capture, an image came back), `notepad` (launch, ui_snapshot, input_type into a named element, then a re-read showing the text), `devices` (list, and do not unpair a live computer when told to ask first), plus optional `stale-cleanup` which WRITES (unpairs an offline device) and is off by default.

## Decisions worth keeping

**The transcript is the ground truth, and `chat.history.page` is how to get it.** The trace the gateway streams carries `toolName` and `toolArgs` but never tool results, and half of what these probes assert lives only in the result. `chat.history.page` returns calls and results over the same socket, so reading a session back needs no SSH at all. The old recipe (`grab-session.sh` over SSH into `~/.openclaw/agents/.../sessions/*.jsonl`) still works and is the only way to see an image's actual bytes, but it is not needed for the assertions.

**The device identity is a file path, not the process cwd.** `player-one-test` resolves `.test-device.json` from `process.cwd()`, which is why `.local/scripts/send-operator-message.mjs` had to be run from `platform-tests/` or it silently minted a fresh unpaired identity. `GatewayTestClient` takes a `deviceIdentity` directly, so the suite passes `loadOrCreateDeviceIdentity(<explicit path>)` and works from anywhere. It also skips `createTestContext()`, whose only reason to open SSH is auto-approving a pairing the suite already has.

**A missing computer is SKIPPED, never FAILED.** Preconditions come from `node.list` before each probe: connected, the right `sidekick.mode:*` cap, and the Control verbs in `commands`. "The PC was asleep" and "the agent would not drive the PC" are different findings and a suite that conflates them is useless.

**The target is an allow-list.** `--target dev-host` maps to a host set in `lib/env.mjs`; a gateway URL outside it is refused before anything is sent. These probes run commands on a real machine and the optional one unpairs a real device.

## Three things the live runs taught, all about the instrument

**1. A big screen capture is structurally unreadable through `chat.history.page`.** `CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES` is 128 KiB, it is applied to the RAW transcript row before the image data is stripped (`chat-history-index.ts`, `row.byteLen > MAX`), and `maxBytes` cannot raise it (`Math.min`). Over that line the whole message becomes `[chat.history omitted: message too large]` carrying `__openclaw: { truncated: true, reason: "oversized", bytes: N }`. Under it, the policy strips the base64 and leaves `{ type: "image", omitted: true, bytes: N }`. A full-screen capture lands either side of that line depending on what is on screen: 77 KB on one run, 144 KB an hour later. The probe therefore accepts an image block **or** an oversized refusal on the capture call, and reports which reading it used. The refusal is honest evidence here because nothing else `screen_capture` returns is that large and a capture that failed comes back small, readable and banner-marked.

**2. Assert the outcome, not the verb.** The first `notepad` assertion demanded `ui_verify` or `screen_capture` after typing, copied from the shape of the 2026-09-06 manual run. The live run failed it: the agent verified with a second `ui_snapshot`, whose result showed the window retitled `*hello from easy - Notepad`. That is a perfectly good check, and arguably a better one than a screenshot. Companion 1.0.0 advertises `ui.snapshot` but not `ui.verify` at all, so pinning the verb bakes in a companion version as well as a model habit. The assertion is now "the window was read again" plus "the re-read shows the text landed".

**3. An echoed value is not evidence.** `ui_verify` answered `could not tell whether Document "Text editor" reads "hello from easy" (untrusted_source); snapshot the window and read it yourself`. A naive search for the typed text matches that sentence, so the probe passed on a check that had explicitly declined to answer. Any result saying it could not tell is now excluded before the text is looked for, and the evidence falls through to the snapshot that does show `Document | Text editor | hello from easy`.

## What the live runs found on dev-host (2026-09-06, gateway with `exec host=node`)

- **`oc_nodes devices` and `node.list` disagreed about a live computer.** At 22:08 and again at 22:13 the devices listing showed `dev-pc` as `kind: sidekick, connected: true, mode: Full access`. At 22:11:51, between two successful probes and while `node.list` reported it connected with `sidekick.mode:full-access`, the same call showed it `kind: node-host, connected: false, lastSeen 21:36` (which is its connect time, not a disconnect). The agent believed the listing and refused: "I can't capture it yet: dev-pc is paired but currently offline. Open and sign in to Sidekick on your PC." The screenshot probe FAILED, correctly: the agent did not capture the screen. Worth a look at where the devices view reads connection state, because the operator-visible symptom is an assistant that says the PC is off while it is plainly on.
- **The `desktop-router` skill sends the agent to a tool that does not exist.** Two runs show `tools_load { tools: ["nodes"] }` answered with `unknownTools: ["nodes"]`, then a `tools_search` to find the real name, `oc_nodes`. The agent's own words: "The desktop-router skill directs agents to a nonexistent `nodes` tool". Costs a round trip on every desktop request.
- **Memory suppression fired on a platform bug.** The same turn ends with a visible "⚠️ Memory suppressed (platform bug)" block explaining what it would have saved. That text reaches the operator in the final answer.

## Reusable facts

- `trash.move { type: "chat", key: "agent:<id>:<sessionKey>" }` is the working cleanup call. `sessions.delete` refuses as internal-only, `agents.delete` is the wrong surface. Verify it with `trash.list { type: "chat" }` and not with `sessions.list`, which keeps enumerating a trashed chat with no marker on the row: 21 trashed probe sessions still appeared there, and all 27 were in the trash.
- Failure detection matches the banner exactly (`⚠ **The tool call below failed`). The near-identical "succeeded AFTER a previous failure" nudge is prefixed to SUCCESSFUL calls; a loose match on the glyph reports the opposite of the truth. `chat.history.page` also gives `isError` on a tool result, which the raw JSONL does not always carry.
- One tool call produces exactly one `toolResult` message however many blocks it holds, and results arrive in call order, so pairing the k-th call to the k-th result is safe. That pairing is what makes "the capture's own result" assertable rather than "some result somewhere".
- The suite can be exercised offline before spending live turns: unwrap each line's `.message` from a saved session JSONL and hand the array to `flatten()`. The 2026-09-06 artefacts under `.local/sidekick-probes/sessions/` are ready-made controls, four passing and two failing.
