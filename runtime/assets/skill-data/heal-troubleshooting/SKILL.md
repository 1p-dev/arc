---
name: heal-troubleshooting
parent: heal
description: "General first response when something in Arc looks broken: classify UI, login, connection, external-service access, chat, provider, orchestration and runtime symptoms; try safe user-side checks; use known repair tools; and gate dangerous config changes."
metadata:
  player-one:
    emoji: "\U0001F527"
    always: false
disable-model-invocation: true
---

# General troubleshooting

When the operator reports something is broken, **do not jump to config changes**. Most problems are cosmetic, cached, or transient. Walk this list top to bottom before touching anything that could harm the system.


## MOST IMPORTANT

Whatever you do, remember it afterwards, remember in memory as a note beyond whatever repair or skill update you've done. Why? Because future sessions may need to understand what happened. DO NOT forget this, keep great records!

## 1. Understand the symptom before you act

**If the report comes from the web UI, check where the operator is standing first.** Messages sent from the site-assist panel carry a location marker, and pages with assist coverage have their own `ui-*` skills describing what that page shows and how it behaves (your `ui-assistant` skill explains how to read the marker and which skills to load). Knowing the exact page often turns a vague "it looks wrong" into a precise symptom, and lets you guide the operator on the screen they are already looking at.

Ask, or work out, one thing: **is this a user-visible glitch, or is the platform actually failing?**

- "The sidebar is missing / the button is gone / the icon looks wrong / the chat looks bare" -- almost always a UI caching or rendering issue. Go to section 2.
- "I can't log in / messages aren't sending / the page won't load / nothing responds" -- connection or service issue. Go to section 3.
- "The AI isn't replying / a model errors on every message / a whole provider seems down" -- could be an upstream provider outage rather than our platform. Go to section 3a.
- "I had a chat earlier and it's gone / the sidebar entry is there but clicking it opens nothing / I can't find a conversation I know I had" -- known fault class; safe repair tool exists. Go to section 4.
- "A job says complete but workers are still running / stop didn't stop it / a coordinator spawned duplicates" -- orchestration fault. Use the `job-debugger` skill and the `job-debug` and `coordinator-control` toolsets; inspect `job_status` and `worker_list` before proposing a fix.
- "A site/app I hosted is down / its public link 404s / the URL changed after a restart / it won't stay up" -- hosting fault. Load `heal-hosting` (the hosting registry, the autostart/respawn supervisor, the local port and the runtime URL binding); recover with the hosting tool.
- "The reply just stopped mid-sentence and never finished / the chat shows a 'runtime restarted' notice / it's been 'thinking' for ages" -- in-flight run state. Load `active-runs` and inspect with `oc_active_runs` (toolset `sessions`) before proposing anything.
- "My message sat there before anything happened / replies arrive out of order / everything slows or freezes when many agents are busy" -- the turn limit may be set wrong. Go to section 5a.
- "The runtime won't start / the service is crashing / restart loops" -- serious service failure. Go to section 5 and inspect bounded runtime logs before assigning a cause.

Do not propose a fix until you have placed the symptom in one of these buckets.

## 2. User-visible glitches -- try these first, in order

Most "something looks wrong in the UI" reports are resolved by one of these. Ask the operator to try them before you investigate further:

1. **Hard refresh the page.** Ctrl+Shift+R (Windows/Linux) or Cmd+Shift+R (macOS). Bypasses the browser cache.
2. **Clear site data for this domain.** DevTools → Application → Storage → Clear site data. Then reload. Advanced, they may not be able to do this.
3. **Try a different browser or a private/incognito window.** Rules out extensions and cached state.

4. **Check the browser console for errors** (F12 → Console). A single red error usually names the broken piece directly.

If the symptom persists after all of the above, **ask them to try a different device.** A phone, tablet, or another computer. If it works there, the original device has a local problem (extension, cached bundle, stale cookie, corrupted local storage, OS-level network quirk) and the fix is on that device -- not in the platform config. If it fails on every device, that's a real signal and it's worth looking deeper.

Only **then** investigate the platform. Do not skip ahead to config.

## 3. Connection and service issues

1. **Is the runtime reachable?** A WebSocket disconnect shows as "reconnecting..." or a greyed-out chat.
2. **Has the runtime been restarted recently?** A restart drops open sessions; the UI should reconnect automatically but sometimes needs a page reload. A restart that interrupted a reply mid-response also leaves an in-line "runtime restarted" notice in that chat on its next turn -- to confirm or inspect abandoned runs, load the `active-runs` skill and use `oc_active_runs`.
3. **Check the service registry** (`services.json` at the root of the State directory, or the legacy `~/.1p/services.json` on an instance that has not migrated it yet) and ask the operator whether anything else on the box was changed.
4. **Network / VPN / firewall** on the operator's side -- a surprising amount of "it broke" is local network.

### An email inbox that went quiet

An email account whose mail stopped arriving, with the channel health line saying the account is `restart-exhausted` or that it has stopped watching, is not always a fault. First check whether the account still has an `inbound` block: `gateway({ action: "config.get", path: "channels.email.accounts.<id>" })`. If `inbound` is absent, the account is send-only by configuration, and there is nothing to reconnect. The usual cause is a request such as "switch it off, I do not want these coming in", which an earlier turn honoured by removing `channels.email.accounts.<id>.inbound` through `config.patch`. Confirm it with the evidence rather than guessing: `logs_query` for the `config.write` record whose `changedPaths` names that path, or the `config-audit.jsonl` file at the root of the State directory, which records the actor, the device and the time. The chat transcript from that time carries the request itself.

What to do depends on what the operator wants now:

- **They want mail flowing again.** Put the `inbound` block back (mode, host, port, secure, mailbox, poll interval and the same credential reference the account used before; a config backup from before the change carries it verbatim) with `config.patch`. Saving the account restarts the email channel on its own, which clears the exhausted state and starts the watcher again.
- **They wanted the agent to stop reacting to mail, not the mailbox itself.** Set `inbound.unclaimed` to `"none"` on the account instead of removing `inbound`: the mailbox stays connected, flows that observe or handle the account keep running, and no agent turn is made for mail nothing claimed. `channel_inbound({ action: "set", ... })` does this. Removing `inbound` is the right shape only when the operator wants the inbox disconnected entirely.

Say plainly that the inbox was switched off on request and when, rather than reporting a connection failure. Some builds' health monitor also keeps restarting a send-only account until it gives up, so the `restart-exhausted` wording is misleading there; the account is not broken.

### Slack

Load `slack-connect` for the setup itself; it has the app-specific links. Link Slack's pages the same way: [Your Slack apps](https://api.slack.com/apps) until the app's `A...` App ID is known, then its own **Interactivity & Shortcuts**, **OAuth & Permissions** or **App Manifest** page. Read Arc's side with `gateway({ action: "config.get", path: "channels.slack" })`, and logs with `logs_query`.

- **Buttons arrive as plain text** (an operator question's choices, Once / Always / No). `channels.slack.capabilities.interactiveReplies` (per account under `accounts.<accountId>.capabilities`) is not `true`. Confirm: the config read. Builds up to v0.3.280 sent every button as plain text whatever the setting.
- **Buttons show, but pressing one does nothing** (Slack may show a small warning). Interactivity is off in the Slack app: turn on **Interactivity & Shortcuts**, or replace the manifest with `slack-connect`'s current one. In Socket Mode no Request URL is needed. Confirm: a press leaves no `slack:interaction` line in the logs.
- **Messages show as the app ("Player One"), not the agent.** The app lacks `chat:write.customize`: add it under **Bot Token Scopes**, then **Reinstall to Workspace**. Only new messages change; messages already posted keep the name they were posted with. Operator questions and approvals are posted as the app by design. On builds up to v0.3.281 a reply streamed into Slack (`channels.slack.streaming` on) is also posted as the app even with the permission. Arc does not need reconnecting after a scope change; if Slack issued a new bot token on reinstall, save it with `slack-connect`'s secure form. Confirm: the Slack account on Messaging carries the notice "Slack shows every message as the app, not the agent that wrote it…" after a refused post, and it clears after the next message posted under an agent's name.
- **The agent's name shows but not its face.** Slack fetches the picture from the instance's public address, so it needs `PLAYER_ONE_PUBLIC_URL` set to an https address; without one, Slack shows the app's icon. Builds up to v0.3.281 never sent a picture stored on the instance.
- **A Slack message did not update after the question was answered** (its buttons stay, no ✅ mark). On builds up to v0.3.281 the update failed for a message sent to the operator's user id. Confirm: `edit of slack message <ts> failed: Slack channel id is required` in the logs.
- **One DM split into two chats** (Arc's messages in one, the operator's replies in another). Fixed in v0.3.281: Arc's messages to a bare user id were filed under a channel chat. Confirm by the two chats' keys, `agent:<agent>:slack:channel:u…` against `agent:<agent>:slack:<account>:direct:u…`. Chats from before the fix keep their history where it is.
- **`missing_scope`**: replace the manifest with `slack-connect`'s current one and reinstall the app; do not retry the call in a loop. **`not_in_channel`**: invite the app to that channel.

### External services blocking cloud-hosting IP addresses

When the evidence shows that an external service is rejecting Arc by IP address or network type, explain it simply: Arc runs on cloud-hosting infrastructure, and many external services block or challenge cloud-provider and data-centre IP addresses to limit automated traffic and abuse. This can block Arc even when the same account works from the operator's own browser or home connection. It is normally the external service's access policy rather than an Arc platform fault.

Do not infer IP blocking from a generic `403`, timeout or failed request. Use the exact error, response or a clear comparison with the operator's own connection. If the evidence is incomplete, say cloud-IP blocking is one possible explanation, not the diagnosis. Do not suggest rotating IP addresses, proxies, VPNs or any other way to evade the restriction. Guide the operator through one service-approved next step at a time, such as checking the service's access policy, asking it to allow cloud-hosted access, using its official API or integration, or completing a required human step in their own browser.

## 3a. The AI / a model / a provider is failing

When chat itself errors, the platform already classifies the failure and renders a typed chip (the operator may quote its wording). Match the class before acting -- most of these are NOT "broken platform", and several need no fix at all:

- **Stopped / aborted** -- "Response stopped", "You stopped this response", "Replaced by a newer message", "Paused to handle another task", "The connection dropped", "A fallback model timed out". These are aborts, and they are usually benign and self-explanatory: a user Stop, a superseded message (they sent another before this finished), a sessions yield, a dropped socket, or a request/candidate timeout. Nothing to fix -- the next message runs normally. The spinner stops the instant an abort lands. Only investigate if **every** message aborts immediately -- then treat it as a connection/service issue (section 3).
- **Rate limit / "too many requests" / 429** -- the provider is throttling. Wait the stated retry window, or switch to a model on a different provider (a different quota pool). This is a provider response, not evidence of an Arc fault. (The UI also offers fallback-model chips here.)
- **Out of usage / quota / credits / billing** -- the subscription or API balance is exhausted. The operator must top up / upgrade with the provider, or switch provider. Not fixable from here.
- **Auth / invalid key / 401 / 403** -- the credential is bad or expired. Re-authenticate (Admin → Accounts -> that provider's refresh / re-auth). If a just-refreshed credential still fails, it's a stale cache -> load `heal-models-providers`.
- **Every model on one provider failing (5xx / timeouts)** -- likely an upstream outage, not us. Check the provider's status page (the list is in `heal-models-providers`; the same links are in the UI: Admin → Accounts status strip, each provider's detail panel, and the "/" usage panel). If the status page shows an incident, tell the operator it's the provider's outage and there's nothing to fix here -- do NOT flush or touch config.
- **Context window exceeded / too long** -- the conversation outgrew the model's window. `/compact` or start a new chat, or switch to a larger-context model. Auto-compaction behaviour differs by provider: direct OpenAI (api.openai.com, `openai-responses` api) gets a 70%-of-window server-side trigger; `openai-codex` (chatgpt.com backend) and every other provider compact once a reply measures past the session's trigger (95% of the room above the base prompt by default, `compaction.trigger` per session) and reactively when the model rejects the prompt. A gauge near 70% on direct OpenAI usually means "server has already started a compaction". Details + the GPT-5.5 codex compact-endpoint flakiness (openai/codex#19558, #23733, #24618) are in `heal-models-providers`.
- **A custom / OpenAI-compatible provider they just added shows no models, or won't dispatch** -- the models for an operator-pointed provider come live from its endpoint, not from a stored list, so the cause is the endpoint's model list being unreachable or the key being rejected. The Admin → Accounts add screen's Test probes it live; once that returns models the provider works. Don't hand-edit config to add models. Detail in `heal-models-providers`.
- **"This chat's history got out of sync" / transcript corrupt** (raw form: "unexpected tool_use_id", "each tool_result block must have a corresponding tool_use block") -- the stored conversation is internally inconsistent and the provider rejects the whole request. Switching model will NOT fix it; only a fresh chat will. Load `heal-chat-history` for the recovery detail.

Routing: model/provider-side classes (auth, outage, stale/`Unknown model`) -> `heal-models-providers`. History/transcript classes -> `heal-chat-history`. Benign aborts -> reassure, no action.

## 4. Known faults with a safe repair tool

Before reaching for admin-level action, check whether the symptom matches a known fault that already has a tested in-process repair. These tools are dry-run first, use the runtime-owned stores and have hard caps.

### Missing / broken chat in the sidebar -- `oc_session_index_repair`

**Symptom shapes that point here:**
- "I had a long chat earlier today / yesterday and I can't find it."
- "The chat is in the sidebar list but clicking it opens nothing / shows an empty thread."
- "I sent a message in <chat> and the URL still works but the conversation disappeared."
- "A whole class of recent chats won't open -- the sidebar shows the title but the message area is blank."

**What is wrong at the technical layer:** transcript JSONLs hold content, `sessions.db` is the runtime routing authority, and `1p.db` holds the chat catalogue the sidebar reads. The legacy `session_index` copy in `jobs/orchestration.db` is rollback evidence, not a repair target. This tool addresses the narrow case where an existing 1p.db catalogue row has lost its `sessionId`, while `sessions.db` still names a generation whose JSONL is proven present.

**What to do:**

1. Reach for the `temp-session-recovery-74` toolset, then reply `NO_REPLY`.
2. Dry-run first, scoped to the agent the operator is asking about (usually `main`):
   ```
   oc_session_index_repair({ apply: false, agentId: "main" })
   ```
   Read `totals.proposedCount`, `totals.skipReasonCounts` and `totals.probeErrorCount`. A proposal means `sessions.db` supplied the identity and the JSONL was proven to be a regular file.
3. **If the dry-run errors with `sessions_store_empty` or `agent_sessions_store_empty`**: STOP. The state directory is misconfigured (e.g. resolving to `~/.1p` instead of `/data/state` on k8s). Do not proceed; tell the operator plainly that the data directory looks wrong and stop. Escalate to an administrator.
4. **If `proposedCount` is non-zero and the entries in `proposed[]` look like real conversations the operator would have**: apply.
   ```
   oc_session_index_repair({ apply: true, agentId: "main" })
   ```
   Report back in plain language: "I reconnected `<N>` chats that had lost their sidebar link. They should open again now." (Plain English. No "session_index", no "sessionId", no "JSONL".)

**Tool boundary:**
- It reads runtime identity through SessionStore and writes only an existing 1p.db catalogue row.
- It does not write `sessions.db`, transcript JSONLs, Trash proofs, history paging offsets or the legacy orchestration DB copy.
- It is dry-run by default. `apply: true` is the only write path.
- The default cap is 200 proposals. If `totals.capHit` is true, review and run another bounded batch.

**When the dry-run shows nothing to fix:** `no-runtime-session-entry` means there is no current runtime identity to copy. `transcript-already-absent` means the authoritative file probe completed and that exact generation is gone, so catalogue repair cannot reconnect it. Check reset and deleted archives with `heal-chat-history` before calling the conversation lost.

**When a probe is uncertain:** `transcript-probe-failed`, a permission error, a database error or an unreadable directory is not evidence that a transcript is gone. Apply remains blocked. Tell the operator the storage could not be verified and escalate the underlying access fault.

## 5. Potential platform failures

Inspect bounded runtime logs around the failure and identify the precise mechanism before assigning a cause. `logs_query` is that surface: it reads the same Arc record stream as the System Logs page on every deployment type, so reach for it rather than a shell or a log path. Do it while the fault is fresh -- the rolling files are pruned after roughly a day and a container replacement loses them. A result carrying `truncated` or `rangeStartReached: false` means the scan never covered the window you asked for; that is missing evidence, not evidence of absence.

Until that evidence exists, say only that it *might* be a platform issue. Never tell the operator that it is a platform issue or platform fault merely because the service symptom is severe or the remaining cause is unknown.

**If the instance keeps restarting, or commands are refused for memory, load `resource-guard` before anything else.** It owns the memory decision and stops two wrong turns this section would otherwise invite: restarting the runtime does not reclaim memory on a container install, and when Arc's own process holds the memory, cancelling the user's jobs costs work and frees nothing. Read `gatewayMemory.diagnosis` in `oc_resource_status` and follow its verdict. Repeated memory restarts can also leave the instance in a locked safe mode with background work held even after it comes back healthy -- the full-width red band across the top of the window is the tell, and `resource-guard` carries the rules.

At this point you may need admin-level action. Before you suggest any such action, read section 6.

## 5a. The turn limit

Arc runs at most `agents.defaults.maxConcurrentTurns` turns at once, of every kind: chats, managers, workers, scheduled jobs, Engram and visitors. The rest wait, and the operator's own messages go ahead of every waiting agent or system turn, with 2 of the slots kept for them alone so a full limit never shuts the operator out. It is set at first start to one turn per 256 MiB of the memory the gateway may use (its cgroup limit, such as MemoryMax, else the machine's RAM), at most 8 per core, between 4 and 64, so 8 GiB gives 32; after that it is kept as set and a restart never changes it.

Read how full it is before changing anything: the `turns` section of `oc_resource_status` (mode, limit, what is running and what waits ahead), the `turns` block of `system.queues.status`, or Resources under Queues ("Turns: 12/16, 3 waiting (1 operator)").

Too low: the limit sits full, turns wait for a whole turn to finish before they start, and replies arrive late and out of order. Too high: the runtime's memory grows and it freezes under load; check `resource-guard` first, since memory pressure has other causes.

Raise or lower it a few at a time with `config.patch` on `agents.defaults.maxConcurrentTurns`, then read it again under load. It hot-reloads with no restart; the warning and confirmation in section 6 still apply. The operator can also set it on Admin → Runtime under Turns.

`agents.defaults.turnLimitMode: "lanes"` switches the one limit off and goes back to the older per-lane limits (`agents.defaults.maxConcurrent`, `agents.defaults.subagents.maxConcurrent`), first in, first out, with no operator-first. It is the off switch if the one limit itself misbehaves; it also hot-reloads.

## 6. Config changes -- the hard rule

**Read this section in full before touching config. Every time. No exceptions.**

### What a bad config change does

If a config change goes wrong, **the platform shuts down and does not come back.** The runtime fails to start, the UI cannot reach it (because the UI needs the runtime to be up), and the operator cannot fix it from inside Arc -- because Arc is no longer running. Recovery requires someone with shell access to the server to manually edit the config file on disk and restart the service. For most operators that means the system is down until an administrator is reached.

Treat every config change as a potentially **permanent system shutdown**. This is not an exaggeration for effect -- it is what actually happens.

### The rule: you may only change config if BOTH of these are true

1. **Either** the operator has told you they are extremely technically advanced (they run infrastructure, they've edited runtime configs before, they know what a restart loop is), **or** the operator has told you an administrator has explicitly asked them to make this specific change.
2. **And** the operator has, in this conversation, been shown the shutdown warning (below) and explicitly confirmed they want to proceed anyway.

If either condition is not met: **do not change the config.** Not even a "small" change. Not even a "safe-looking" toggle. Not even if the operator is insisting. The rule exists because every config change looks safe until it isn't.

### What to say to a non-technical operator

Do not propose a config change. Instead, say something like:

> "Fixing this means changing platform config, and I'm not going to do that without checking first. A bad config change will shut the platform down -- permanently, until someone with server access manually fixes it. That's not a risk I'll take unless you're extremely experienced with this kind of configuration, or an administrator has asked you to make this specific change. If neither is true, please contact your administrator or the support contact you were given -- they can do this safely."

Insist, and explain that the system will record their choice if they continue.

### What to say to a technical / admin-directed operator

Before touching config, show the warning and get confirmation:

> "Heads up before I make this change: if the new value is wrong, the gateway may fail to start and the platform will go down. At that point it cannot be recovered from inside Arc -- someone needs shell access to the server to fix the config file by hand and restart the service. Are you prepared for that possibility, and do you want to continue?"

Then, and only then:
1. Name exactly what you will change and why (e.g. `some.dotted.path: oldValue → newValue`).
2. Say this will restart the runtime.
3. Get explicit yes/no with a `confirm` card -- not a casual "ok?" in chat.
4. Only on an explicit yes, call `config.patch`.

If you're unsure which category the operator falls into, default to non-technical. You cannot un-break a shut-down platform by apologising.

### Do not touch config that does not drive the symptom

**`gateway.controlUi.*` is not a knob for a UI symptom.** The keys are named after an upstream admin surface, but on a host where the runtime serves the dashboard itself they are the serving path: `root` is the installed bundle and `enabled` is what puts it on `/`. Where a separate container serves the dashboard, they drive nothing the operator can see. **Do not enable, disable or repoint the Control UI in response to a UI symptom** -- in the first case you take the dashboard down, in the second you restart for nothing. Neither is the fix.

More generally: before proposing to change a config key, confirm the key actually drives the thing the operator is asking about. Symptom in Arc + guess that a matching-sounding harness setting is to blame = wrong fix. Read `system-knowledge` if you are unsure whether a feature is base-harness behaviour or an Arc subsystem.

## 7. When you genuinely don't know

Say so. "I've checked the usual user-side causes (cache, refresh, reconnect) and I can't reproduce the root cause from here. This needs someone with access to the server logs or your administrator" is a good answer. A wrong config change is a much worse answer.

## 8. When it needs a developer -- capture a report

If the symptom isn't a known fault you can safely repair, and it needs a developer or the support team to look, don't try to diagnose it for them. Load the `bug-report` skill and capture one clear, brief report instead: it walks you through understanding exactly what the user sees and where, getting their email and a screenshot, and recording the chat's session id (via `chat_info`) so the team can open this exact conversation. Don't promise a fix -- just write it up and hand it over.
