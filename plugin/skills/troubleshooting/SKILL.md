---
name: troubleshooting
description: What to check when the operator reports something is broken -- UI glitches, missing features, login problems, connection drops, missing chats in the sidebar. Covers the "try this first" checklist (refresh, cache, reconnect), how to tell a user-visible symptom apart from a real platform fault, the known-faults that have a safe repair tool (e.g. `oc_session_index_repair` for chats whose sidebar entry exists but won't open), and the hard rule that config changes are dangerous and must be gated on operator expertise.
metadata:
  openclaw:
    emoji: "\U0001F527"
    always: false
disable-model-invocation: true
---

# Troubleshooting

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
- "A site/app I hosted is down / its public link 404s / the URL changed after a restart / it won't stay up" -- hosting fault. Load `heal-hosting` (the host_site registry, the autostart/respawn supervisor, the local port, the sidecar URL binding); recover with the host_site tool.
- "The reply just stopped mid-sentence and never finished / the chat shows a 'gateway restarted' notice / it's been 'thinking' for ages" -- in-flight run state. Load `active-runs` and inspect with `oc_active_runs` (toolset `sessions`) before proposing anything.
- "The gateway won't start / the service is crashing / restart loops" -- real platform fault. Go to section 5.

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

1. **Is the gateway reachable?** A WebSocket disconnect shows as "reconnecting..." or a greyed-out chat.
2. **Has the gateway been restarted recently?** A restart drops open sessions; the UI should reconnect automatically but sometimes needs a page reload. A restart that interrupted a reply mid-response also leaves an in-line "gateway restarted" notice in that chat on its next turn -- to confirm or inspect abandoned runs, load the `active-runs` skill and use `oc_active_runs`.
3. **Check the service registry** (`~/.openclaw/services.json`) and ask the operator whether anything else on the box was changed.
4. **Network / VPN / firewall** on the operator's side -- a surprising amount of "it broke" is local network.

## 3a. The AI / a model / a provider is failing

When chat itself errors, the platform already classifies the failure and renders a typed chip (the operator may quote its wording). Match the class before acting -- most of these are NOT "broken platform", and several need no fix at all:

- **Stopped / aborted** -- "Response stopped", "You stopped this response", "Replaced by a newer message", "Paused to handle another task", "The connection dropped", "A fallback model timed out". These are aborts, and they are usually benign and self-explanatory: a user Stop, a superseded message (they sent another before this finished), a sessions yield, a dropped socket, or a request/candidate timeout. Nothing to fix -- the next message runs normally. The spinner stops the instant an abort lands. Only investigate if **every** message aborts immediately -- then treat it as a connection/service issue (section 3).
- **Rate limit / "too many requests" / 429** -- the provider is throttling. Wait the stated retry window, or switch to a model on a different provider (a different quota pool). Not a platform fault. (The UI also offers fallback-model chips here.)
- **Out of usage / quota / credits / billing** -- the subscription or API balance is exhausted. The operator must top up / upgrade with the provider, or switch provider. Not fixable from here.
- **Auth / invalid key / 401 / 403** -- the credential is bad or expired. Re-authenticate (Settings -> Providers -> that provider's refresh / re-auth). If a just-refreshed credential still fails, it's a stale cache -> load `heal-models-providers`.
- **Every model on one provider failing (5xx / timeouts)** -- likely an upstream outage, not us. Check the provider's status page (the list is in `heal-models-providers`; the same links are in the UI: Settings -> Providers status strip, each provider's detail panel, and the "/" usage panel). If the status page shows an incident, tell the operator it's the provider's outage and there's nothing to fix here -- do NOT flush or touch config.
- **Context window exceeded / too long** -- the conversation outgrew the model's window. `/compact` or start a new chat, or switch to a larger-context model. Auto-compaction behaviour differs by provider: direct OpenAI (api.openai.com, `openai-responses` api) gets a 70%-of-window server-side trigger; `openai-codex` (chatgpt.com backend) and every other provider compact only reactively when the model rejects the prompt. So a 70-95% gauge on `openai-codex`/Anthropic/OpenRouter means "real headroom is shrinking", while the same gauge on direct OpenAI usually means "server has already started a compaction". Details + the GPT-5.5 codex compact-endpoint flakiness (openai/codex#19558, #23733, #24618) are in `heal-models-providers`.
- **A custom / OpenAI-compatible provider they just added shows no models, or won't dispatch** -- the models for an operator-pointed provider come live from its endpoint, not from a stored list, so the cause is the endpoint's model list being unreachable or the key being rejected. The Settings -> Providers add screen's Test probes it live; once that returns models the provider works. Don't hand-edit config to add models. Detail in `heal-models-providers`.
- **"This chat's history got out of sync" / transcript corrupt** (raw form: "unexpected tool_use_id", "each tool_result block must have a corresponding tool_use block") -- the stored conversation is internally inconsistent and the provider rejects the whole request. Switching model will NOT fix it; only a fresh chat will. Load `heal-chat-history` for the recovery detail.

Routing: model/provider-side classes (auth, outage, stale/`Unknown model`) -> `heal-models-providers`. History/transcript classes -> `heal-chat-history`. Benign aborts -> reassure, no action.

## 4. Known faults with a safe repair tool

Before reaching for admin-level action, check whether the symptom matches a known fault that already has a tested in-process repair. These tools are safe by design (dry-run first, no JSONL or sessions.json writes, hard caps), and the cost of running them on a thread that turns out to be fine is zero.

### Missing / broken chat in the sidebar -- `oc_session_index_repair`

**Symptom shapes that point here:**
- "I had a long chat earlier today / yesterday and I can't find it."
- "The chat is in the sidebar list but clicking it opens nothing / shows an empty thread."
- "I sent a message in <chat> and the URL still works but the conversation disappeared."
- "A whole class of recent chats won't open -- the sidebar shows the title but the message area is blank."

**What's actually wrong (the technical layer, for your own understanding -- do not narrate this to the operator):** the platform tracks three views of every chat. The transcript file on disk (the messages themselves), `sessions.json` (the sessionKey → sessionId map the gateway uses to route a URL to a transcript), and `session_index` (the SQLite cache the sidebar reads). They normally agree. The bug we hit periodically is that `session_index` loses the `sessionId` linkage on certain rows -- so the sidebar shows the row (it has the title and date), but clicking it cannot resolve to the actual transcript. The transcript is fine; the link is broken.

**What to do:**

1. Reach for the `temp-session-recovery-74` toolset, then reply `NO_REPLY`.
2. Dry-run first, scoped to the agent the operator is asking about (usually `main`):
   ```
   oc_session_index_repair({ apply: false, agentId: "main" })
   ```
   Read the response. The interesting field is `totals.proposedCount` (rows where we have a sessions.json sessionId + the JSONL is on disk = safe to reconnect) and `totals.skipReasonCounts` (rows we could NOT propose a fix for, with reasons).
3. **If the dry-run errors with `sessions_store_empty` or `agent_sessions_store_empty`**: STOP. The state directory is misconfigured (e.g. resolving to `~/.openclaw` instead of `/data/state` on k8s). Do not proceed; tell the operator plainly that the data directory looks wrong and stop. Escalate to an administrator.
4. **If `proposedCount` is non-zero and the entries in `proposed[]` look like real conversations the operator would have**: apply.
   ```
   oc_session_index_repair({ apply: true, agentId: "main" })
   ```
   Report back in plain language: "I reconnected `<N>` chats that had lost their sidebar link. They should open again now." (Plain English. No "session_index", no "sessionId", no "JSONL".)

**What the tool will NEVER do, so you don't have to worry:**
- It never writes to `sessions.json` or transcript JSONLs. Read-only on both.
- It never inserts new sidebar rows. It only updates the `sessionId` field on existing rows that already have the wrong / empty value.
- It is dry-run by default. `apply: true` is the only way it writes anything.
- Hard cap of 200 proposed fixes per call. If `totals.capHit` is true, run it again to get the next batch.

**When the dry-run shows nothing to fix** (`proposedCount: 0` and the skip counts are dominated by `no-sessions.json-entry` or `jsonl-missing-on-disk`): the chats the operator is missing aren't recoverable by this tool -- either the sessions.json entry never existed, or the transcript file is genuinely gone. Tell the operator plainly: "I checked, and the chats you're missing don't have their messages saved anywhere I can recover from. Most of those are usually old scheduled-job runs rather than real conversations, but if you're sure you had a specific chat that's now empty, that one's gone."

## 5. Real platform faults

At this point you may need admin-level action. Before you suggest any such action, read section 6.

## 6. Config changes -- the hard rule

**Read this section in full before touching config. Every time. No exceptions.**

### What a bad config change does

If a config change goes wrong, **the platform shuts down and does not come back.** The gateway fails to start, the UI cannot reach it (because the UI needs the gateway to be up), and the operator cannot fix it from inside Easy -- because Easy is no longer running. Recovery requires someone with shell access to the server to manually edit the config file on disk and restart the service. For most operators that means the system is down until an administrator is reached.

Treat every config change as a potentially **permanent system shutdown**. This is not an exaggeration for effect -- it is what actually happens.

### The rule: you may only change config if BOTH of these are true

1. **Either** the operator has told you they are extremely technically advanced (they run infrastructure, they've edited gateway configs before, they know what a restart loop is), **or** the operator has told you an administrator has explicitly asked them to make this specific change.
2. **And** the operator has, in this conversation, been shown the shutdown warning (below) and explicitly confirmed they want to proceed anyway.

If either condition is not met: **do not change the config.** Not even a "small" change. Not even a "safe-looking" toggle. Not even if the operator is insisting. The rule exists because every config change looks safe until it isn't.

### What to say to a non-technical operator

Do not propose a config change. Instead, say something like:

> "Fixing this means changing platform config, and I'm not going to do that without checking first. A bad config change will shut the platform down -- permanently, until someone with server access manually fixes it. That's not a risk I'll take unless you're extremely experienced with this kind of configuration, or an administrator has asked you to make this specific change. If neither is true, please contact your administrator or the support contact you were given -- they can do this safely."

Insist, and explain that the system will record their choice if they continue.

### What to say to a technical / admin-directed operator

Before touching config, show the warning and get confirmation:

> "Heads up before I make this change: if the new value is wrong, the gateway may fail to start and the platform will go down. At that point it cannot be recovered from inside Easy -- someone needs shell access to the server to fix the config file by hand and restart the service. Are you prepared for that possibility, and do you want to continue?"

Then, and only then:
1. Name exactly what you will change and why (e.g. `some.dotted.path: oldValue → newValue`).
2. Say this will restart the gateway.
3. Get explicit yes/no via `user_prompt` -- not a casual "ok?" in chat.
4. Only on an explicit yes, call `config.patch`.

If you're unsure which category the operator falls into, default to non-technical. You cannot un-break a shut-down platform by apologising.

### Do not touch config that isn't ours

**The harness Control UI is not part of Easy.** It's an upstream admin feature of the underlying agentic harness. If the operator is using the Easy UI (`ui/`), `gateway.controlUi.*` has nothing to do with their experience. **Do not enable, disable, or even mention the Control UI in response to an Easy UI symptom.** You'll be "fixing" something that isn't the problem and risking a restart for nothing.

More generally: before proposing to change a config key, confirm the key actually drives the thing the operator is asking about. Symptom in Easy + guess that a matching-sounding harness setting is to blame = wrong fix. Read `system-knowledge` if you are unsure whether a feature is base-harness behaviour or an Easy subsystem.

## 7. When you genuinely don't know

Say so. "I've checked the usual user-side causes (cache, refresh, reconnect) and I can't reproduce the root cause from here. This needs someone with access to the server logs or your administrator" is a good answer. A wrong config change is a much worse answer.

## 8. When it needs a developer -- capture a report

If the symptom isn't a known fault you can safely repair, and it needs a developer or the support team to look, don't try to diagnose it for them. Load the `bug-report` skill and capture one clear, brief report instead: it walks you through understanding exactly what the user sees and where, getting their email and a screenshot, and recording the chat's session id (via `chat_info`) so the team can open this exact conversation. Don't promise a fix -- just write it up and hand it over.
