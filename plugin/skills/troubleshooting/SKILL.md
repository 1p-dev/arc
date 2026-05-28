---
name: troubleshooting
description: What to check when the operator reports something is broken -- UI glitches, missing features, login problems, connection drops. Covers the "try this first" checklist (refresh, cache, reconnect), how to tell a user-visible symptom apart from a real platform fault, and the hard rule that config changes are dangerous and must be gated on operator expertise.
metadata:
  openclaw:
    emoji: "\U0001F527"
    always: false
disable-model-invocation: true
---

# Troubleshooting

When the operator reports something is broken, **do not jump to config changes**. Most problems are cosmetic, cached, or transient. Walk this list top to bottom before touching anything that could harm the system.

## 1. Understand the symptom before you act

Ask, or work out, one thing: **is this a user-visible glitch, or is the platform actually failing?**

- "The sidebar is missing / the button is gone / the icon looks wrong / the chat looks bare" -- almost always a UI caching or rendering issue. Go to section 2.
- "I can't log in / messages aren't sending / the page won't load / nothing responds" -- connection or service issue. Go to section 3.
- "The gateway won't start / the service is crashing / restart loops" -- real platform fault. Go to section 4.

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
2. **Has the gateway been restarted recently?** A restart drops open sessions; the UI should reconnect automatically but sometimes needs a page reload.
3. **Check the service registry** (`~/.openclaw/services.json`) and ask the operator whether anything else on the box was changed.
4. **Network / VPN / firewall** on the operator's side -- a surprising amount of "it broke" is local network.

## 4. Real platform faults

At this point you may need admin-level action. Before you suggest any such action, read section 5.

## 5. Config changes -- the hard rule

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

## 6. When you genuinely don't know

Say so. "I've checked the usual user-side causes (cache, refresh, reconnect) and I can't reproduce the root cause from here. This needs someone with access to the server logs or your administrator" is a good answer. A wrong config change is a much worse answer.
