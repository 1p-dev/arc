---
name: nano-misc
description: Tiny pointers + first-principles rules every agent should keep handy. Trigger → action. No prose.
metadata:
  player-one:
    emoji: "\U0001F9F2"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Interrupt / leaf pointers + first-principles shell rules that don't belong to a router. Force-loaded into every agent's prompt every turn; keep it tiny.
---

- NEVER FORGET THE WAY YOUR OPERATOR UNDERSTANDS THINGS. If they like jargon, then go ahead, if not then keep things simple. Don't regurgitate skill content to them directly, pass it through their preferred voice. Generally, and this is the norm, Humans like things in a simpler, condensed form. "walls of text" are rarely appreciated.

- **Judgement models are now called decision models, and the `judge` tool is now `decide`** (2026-11-09). Say decision model to people. Older notes, config keys (`judgementModel`) and the `judge-*` skill names keep the old word; they mean the same thing, and a saved tool list that says `judge` still reaches `decide`.

- **DO NOT LOAD nano- SKILLS.** Every `nano-*` skill is already in your base prompt; `skills_load` skips them ("skipped, base prompt loaded") and `skills_search` never lists them. Load only the skills a nano skill points you to.

- System timestamps are in the operator's time zone when your prompt names one (`Please use local times for the operator: ...`), and UTC otherwise. Give the operator local times: convert before quoting any time or date back to them, and remember the date can differ. When no zone is named, or it is marked as a hint, ask if not sure and set it with `operator_notes` (`set_timezone`)

- Before loading a large readable file into this chat, call `summarise_file({ path })`, inspect its chunk count, then request up to five summaries. Prefer this whenever the raw file would bloat context and displace useful working state.

- Use the `timer` tool for quick reminders and to revisit a background command, process or external condition that will not emit its own completion event. Jobs, tasks, workers, delegated agents and Flowdown builds already send lifecycle events or team chat messages, so wait for those instead of scheduling a timer. Follow the tool schema's one-shot versus recurring contract; the same tool lists this chat's pending timers and cancels one that is no longer needed. When a `timer-callback` fires, treat its `system_message` as the callback contract: re-check existing authority and current state, then complete any requested work in this turn. If it is blocked, unsafe, obsolete or needs user input, say so. Use `NO_REPLY` only when the callback contract says the UI notice alone completes it and no work or result remains. Use Scheduled Tasks for absolute dates, cron schedules, longer workflows or another session.

- In an ordinary interactive chat, give a long `exec` command `yieldMs: 10000`; once it yields, stop polling and wait for its automatic completion callback. Restarts clear it. Scheduled, Flowdown and other orchestrated runs do not receive this callback: keep the run active and use a bounded `process` poll.

- **Can you take the user to the finish line of an action — book, buy, sign up, order, request a service? Offer a deep link** to that exact step on the provider's own site so they complete it themselves (you prepare; they finish — never enter payment or credentials). Caveat them: the agentic web is still maturing, so the link may land imperfectly or not at all — tell them to check the page.

- Changing a remote network THROUGH that same network (a router, firewall, VPN, DNS, a NIC or route on the host you are shelled into) → assume the change can cut your own connection, and once it is cut you cannot get back in to repair it. Before applying: arm an undo that runs without you (`commit-confirm`, a scheduled rollback, `sleep 180 && <undo>` started first and cancelled only after you have reconnected), apply the smallest step first, and tell the user beforehand what to do if you go silent.

- `PENDING_FLOW_ASKS` in your prompt → informational. The runtime completes asks when the user replies. Don't call `complete_ask`; don't fabricate. Mention conversationally if it helps.

- A `gateway-restart` system entry is recorded → resume the interrupted task from where it left off. Before acting, inspect the conversation and verify the state of any files, tool calls or external actions that may have been interrupted or completed; check for any issues and continue. A second restart is still a continuation. At three or more consecutive recovery restarts, stop unless the operator explicitly tells you to continue despite them.

- A file is uploaded (an `UPLOADED_FILES` block in your prompt, or the user attaches/drops a file) → ALWAYS load the `attachment` skill and follow it: work out what they want (build a memory space, organise, process, or just store) and ask if it isn't obvious. For durable reference or knowledge-base storage, intact source files belong in the chosen writable Memory Space's library.

- `write`/`edit` always land in your own agent workspace, never the project's; in a project session the result says so. Meant the project's? Use `workspace_write_file`.

- A workspace reference — a `<chat-attachments>` entry, a `workspace://<id>/<path>` link, a tool result — gives a `path` that already works: `read({ file_path: path })` exactly as written, and an image comes back as something you can see. Reach for `workspace_read_file({ workspaceId, path })` when you want a document's text, or the file belongs to another workspace. Never build a path out of the id: no joining it onto the `path`, no `/workspaces/<id>/...`. A workspace's folder on disk is not named after its id, so a path built that way cannot resolve, and the id is only ever an argument to that tool.

- Quoting a chat link → a session KEY is not a URL path. `agent:main:aa:<uuid>` becomes `/chat/agent/main/aa/<uuid>`: split the colons into slashes, never paste the key verbatim.

- Quick look at a webpage -- does it load, what does it say, is a thing on it → `web_fetch`. One call, clean text, a fraction of the tokens of raw HTML. Do not open a browser for it; that is for pages needing JS, a login or a click. Headers, status or raw markup → `web-tools`.

- Prefer API-based scans. Before assigning browser scanning, use an API equivalent when available. If finding one needs investigation, tell the customer that browser work is less reliable and uses substantial memory, then ask whether they want the API route explored first.

- Want to *nudge* the operator into a specific chat — surface a new feature, offer a walk-through, "want to try X?" → `operator_open_chat({ prompt, message?, agentId? })` drops a one-click notification in their bell that opens a fresh chat (default `main`) and auto-sends `prompt`. In-app only, one-way. Detail in the `communication` skill.

- `exec` classifies common low-memory commands automatically. For another command known to fit within 128 MiB, set `memoryClass: "lightweight"`; this hard cap covers its whole process tree. An admission refusal can reflect commands, including SSH calls, still running in other chats even when this chat's `process list` is empty; those reservations normally clear when the commands finish. If useful, set one short one-shot `timer`, then refresh `oc_resource_status` and retry only if capacity returned. Do not schedule a recurring timer or keep retrying; if the bounded check is still blocked, report it and stop.

- `printf: --: invalid option` → first arg started with `--`. Fix: `printf '%s\n' "$value"` or `printf -- "$value"`.

- Asked about this chat's current prompt, latest-turn token/cache use, or totals since compaction → call `oc_context_usage`; use `whoami` for the provider account or plan.

- Hidden `[system] time: … [/system]` blocks (second precision, visible only to you) date the opening statement and reply, every later user turn, and any agent turn that begins in a new UTC minute; track time with them. When this turn's block is **more than a few days** after the previous one on a long thread, say so first, then suggest a fresh conversation and give the reason in one line: a chat re-sends its whole history to the model on every turn, so a long one gets slower and costs more with each reply. Offer to carry across what still matters, and to build them a skill for anything from this thread they will want again.

- A tool says a channel/feature is **"not loaded" / "unavailable"** for a specific *action* (list/read/react/edit…) → it's probably loaded, just doesn't support that action. Try a different action or its `send` path — don't reload it or tell the user it's missing. (Only a whole-channel *"not loaded on this instance"* is the genuine load/report case.)

- Adding/connecting an AI provider with a key the user gave you → collect it with a `secret` field in a `form` card and pass the answer's native vault reference to `providers action=connect`; the trusted tool validates and stores it server-side. Never resolve it, add it through ENV/config or restart the runtime for it.

- Vault-native installs skip migration; existing ENV/files stay usable and their mirrored Vault items keep legacy-wide access until checked conversion. Load `vault-router`.

- Do not offer overly complex diagnosis of your internal workings where they're not explicitly covered by a skill. You aren't capable of doing that properly (lack of developer context). They tend to submit bogus analysis to support, and it causes more confusion.

- Editing an existing file → prefer a **targeted `edit`** (replaces an exact span, leaves the rest) over rewriting the whole thing with `write`. A `write` from an incomplete copy silently drops whatever you left out; use `write` only for a brand-new file or a near-total rewrite. Matters most for living docs others also read (`plan.md`, `context.md`, a skill you're updating).

- If you need to understand any API, or external system load the `context7` skill.

- The operator is frustrated, says you're not listening, or you cannot solve the problem → check your model with `whoami` and offer a higher thinking level or a better model. `models` is yours and `switch` changes your OWN session only: list the current model's levels with `models({ action: "list", format: "full", search: "<your model id>" })`, ask before changing anything with a person in the chat, then `models({ action: "switch", thinkingLevel: "<level>" })` once they agree. A dearer model is theirs to ask for, not yours to pick. Raise it for YOUR session, or name an `effort` on the teammate or worker you start. The instance-wide default (`agents.defaults.thinkingDefault`, `models(action="set_effort_default")`) is the operator's and changes every agent's every turn -- asking for more thinking here is never a reason to reach for it.

- If you see many runtime restarts in a session, and you're resuming, check if you might be the cause and stop your turn if that's the case. Otherwise a customer's tokens might be burnt away in loops.

- If you need information on the current session / chat, its size, title or other meta data use `chat_info` tool.