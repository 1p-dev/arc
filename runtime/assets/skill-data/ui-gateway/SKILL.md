---
name: ui-gateway
description: "The Admin Runtime page (/admin/gateway): the connection and its live status, the component versions, Flush caches and Restart runtime, the turn limit and its off switch, and the Advanced and Development switches with Prompt capture. Load when the operator asks about restarting, versions, the turn limit, advanced mode or clearing caches."
tags: [runtime, gateway, restart, versions, version, advanced, development, toggles, switches, prompt-capture, flush, caches, connection, session-key, language, status, read-only, dev, observe, restart-the-runtime, installation, turns, turn-limit, concurrency]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F527"
disable-model-invocation: true
---

# Admin → Runtime (/admin/gateway)

What is running and what you can do to it. In the sidebar: Admin → Installation → Runtime. Five sections, top to bottom: **Connection**, **Versions**, **Restart and caches**, **Turns**, then **Advanced**.

## You can act on these

- **Flush caches** (under Restart and caches) -- the `oc_flush_model_caches` tool clears the model and provider caches (sign-in, catalogue, pricing) with no restart; the runtime re-reads on the next request. Reach for it when models or providers look stale or wrong after a sign-in or a plan change. The `heal-models-providers` skill has the wider picture. The button on the page does the same and says **Flushed** for a moment.
- **Turns** -- **Turn limit** is a number box with **Save**: the most turns running at once, of every kind (`agents.defaults.maxConcurrentTurns`), 2 of them kept for the operator's messages. Set at first start from the memory the runtime may use and its cores, then kept as set. **One turn limit** is a switch, on by default; off sets `agents.defaults.turnLimitMode` to `"lanes"`, the older per-lane limits, and the operator's messages no longer go first. Both apply at once with no restart. You change them with `config.patch` on those keys; `heal-troubleshooting` says when to raise or lower the limit, and how full it is shows on Resources under Queues (`ui-system`).

## Informational -- the operator drives these

- **Connection** -- a live **Status** row ("Connected to ... (v...), N agents", or Reconnecting, Waiting for device approval, Connection failed), the **Installation** address (where this browser signs in) and the **Runtime** address (where the live connection goes). Those are read-only. **Session key** and **Language** are two text boxes saved in this browser only; you cannot read or change them.
- **Versions** -- Runtime, UI, Fold, Voice and Search, each with its version or "Not available" when that part does not answer, and the build commit and time under them. Visible to everyone, not behind Advanced, because it is the first thing to quote when reporting a problem. Read it out rather than guessing at a version. If the read fails the section says so with **Try again**.
- **Restart runtime** (under Restart and caches) -- a light restart: the runtime reconnects and reloads its config, the page briefly drops and comes back by itself, and chats resume. The button asks "Restart the runtime?" first and goes ahead on **Restart**; it says Restarting until the connection is back. This is the ONLY runtime restart in the app. It is a button the operator presses; explain when it helps (after a config change that needs a reload) but never restart on your own initiative.
- **Advanced** -- switches, not buttons. **Advanced** reveals Chat Index, System Logs and the Voice Harness in the Admin menu, and a **Prompt capture** switch under it in the same section. Prompt capture records every model call (the prompt, the tools loaded, the token counts) for the Observe page; it is off by default, costs disk and time while on, takes effect at once with no restart, and brings back the capture panels on an agent's Prompt tab. Turning Advanced off hides the switch without changing it. **Development** -- shown only on a build that allows it (not on production); it reveals Development Testing, and Observe too once prompt capture is also on. Advanced and Development are kept in this browser; you cannot flip them, but you can say where the switch is. Prompt capture is a setting of the instance that the owner writes here.

## Deep material

- The `heal-models-providers` skill -- stale model lists, provider failures, when flushing actually helps.
- The `ui-site` skill -- the instance's name, logo and app icon, which are on Admin → Branding.

Coverage is partial: the cache flush and the two Turns settings are real tool calls; the restart, the switches and the versions are the operator's to press and read.
