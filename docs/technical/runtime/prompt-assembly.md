# Prompt assembly and instruction scopes

This page explains how [Agents](https://docs.1p.dev/parts/agents/) get their standing instructions, and the scopes described in [Projects](https://docs.1p.dev/working/projects/).

Every turn builds its own system prompt. Nothing is assembled once and reused: files are read from disk, skills and tools resolve for this agent and this session, and the result is ordered so the part shared with every other agent comes first and a provider's prompt cache can reuse it.

## The hook

The runtime fires `before_prompt_build` twice per turn, and one callback handles both phases (`runtime/src/agents/prompt/builder-hook.ts`). Three prompt hooks register themselves onto the runtime's registry from `runtime/src/agents/prompt/register-core-hooks.ts`: the builder, the `agent:bootstrap` file filter and the assistant-image pair. Registration is inverted so that naming the builder in the registry cannot drag its dependency cone into every plugin module.

## The order the code runs

1. Phase `tools`. `buildToolsPhaseResult` gathers the visibility inputs the decider needs and returns them as `toolVisibilityInputs`. It decides nothing; `resolveTurnAllowList` intersects at the attempt site.
2. Phase `context`. Session facts resolve: agent id, session key, the turn's surface (its prompt source, webchat, voice, channel or subagent, and the channel it arrived on; [The surface a turn is read on](#the-surface-a-turn-is-read-on) below) and whether this is the first turn.
3. The agent's workspace resolves, `prompt-config.json` is read through a five-second cache, and host system paths are built, split into a host-wide block and an agent-workspace block.
4. Mode `none` returns a single full stop and stops. That is how the passthrough agent is configured.
5. For the configured default agent only, the update-gate directive and, when the safeguard is active, the low-disk directive with its skill body, which rides the model tail rather than the cached prefix.
6. The registered primary Memory Space's `READ.md` is loaded.
7. `basePrompt.customText`, if set, short-circuits the rest: the update directive and that text as the prompt, the operator's time zone line and the memory section as the terminal block, and the open todo count, the open operator questions and the low-disk safeguard on the model tail.
8. Skills resolve into force-loaded, hinted and discoverable tiers, then split into shared, role and agent scopes. Forge, flow-editor and channel injections are added here. A large upload adds none: its `UPLOADED_FILES` tail block tells the agent to load the `attachment` skill, so the cached prompt does not move when an upload lands or expires.
9. Tool visibility resolves and the hint tables render, empty for a sandboxed agent, which cannot load what they advertise.
10. Bootstrap files are read through a stat-validated cache; the three instruction scopes are read fresh, in one concurrent batch.
11. Turn-scoped blocks are collected for the model tail, then a sandboxed agent's `KNOWLEDGE/*.md` and an orchestration agent's job context.
12. The builder returns `systemPrompt` (the shared prefix), `appendFinalSystemContext` (the terminal block) and the model tail in two texts, `appendTrailingModelContext` (rules) and `appendTrailingQuotedContext` (what quotes somebody), each whenever it has anything, on every return path.
13. The runtime composes the final text in `composeSystemPromptTerminalContext` (`runtime/src/agents/pi-embedded-runner/run/attempt.thread-helpers.ts`): shared prefix, its own standing `## Mid-turn messages` guidance, then the terminal block. It skips this for the `engram` agent and for a suppressed prompt, so a section placed only in the terminal block is lost on those paths. The model tail never enters the system prompt: the runner delivers it as a transcript entry ([The model tail](#the-model-tail) below).

## The sections

| Section | Block | Fed by |
|---|---|---|
| Force-loaded skill bodies, then `## Available Skills` | shared | skills common to every ordinary role |
| `## System paths`, `## What survives a restart` | shared | state dir, config file, tools dir, `PLAYER_ONE_PUBLIC_URL` |
| `## Mid-turn messages` | runtime | `buildMidTurnSteeringPromptSection` |
| Role force-loads, then `## Additional Skills` | terminal | role, project, channel and session skills |
| Update directive | terminal | the update gate, default agent only |
| `prependText` | terminal | prompt config |
| Forge and flow-editor directives | terminal | the kind of session |
| `## Available Tools`, `## Available Toolsets` | terminal | the hinted tier and the toolset registry |
| `## Cards` | terminal | the cards guidance, for an agent that holds `ui_show`, on a turn a card can be seen on (`agents/prompt/ui-cards-section.ts`) |
| Instruction hierarchy | terminal | the three instruction files |
| Bootstrap files under `## <filename>`, with `## About the operator` after ROLE.md | terminal | workspace files enabled in prompt config; the operator card's notes for a non-sandboxed agent in the operator's own chats, the name alone for a sandboxed agent or in a chat another instance started; an ordinary agent's `MEMORY.md` in the operator's own chats, the runs of jobs the operator made and the helpers started from either, a sandboxed agent's as its prompt config says (`withholdsMemoryNotes`, `agents/prompt/operator-section.ts`) |
| `## Agent workspace` | terminal | this agent's workspace path |
| `## Runtime` | terminal | agent name and id, workspace, source, channel; then `Please use local times for the operator: <zone>`, the card's zone else the browser's marked as a hint, never the host's, and none for a sandboxed agent or a chat another instance started |
| `appendText` | terminal | prompt config |
| `## Agent Skills` | terminal | skills in `<workspace>/skills/` |
| `## Primary memory READ.md` | terminal | the registered primary Memory Space; an ordinary agent's in the operator's own chats, the runs of jobs the operator made and the helpers started from either (`withholdsMemoryNotes`). A group or contact chat has one line in its place saying the notes are not loaded there (`memoryNotesWithheldLine`) |
| Sandbox knowledge | terminal | `KNOWLEDGE/*.md`, sandboxed agents only |
| Component versions, `[Active surfaces: ...]`, conversation mode, the operator's notification mode (`Notification mode: …`, `Notification mode: none.` when the store was read with none in force, or omitted on a failed read; withheld on every turn `withholdsOperatorFacts` withholds), a hosted chat's one-line reminder that the reply leaves this instance | model tail (never a system block, since 2026-09-11; the component versions since v0.3.257, #867) | background version refresh and the voice tunnel, surface presence, the node registry, voice modes, `buildOperatorNotificationModeLine` (`agents/prompt/operator-section.ts`), and whether somebody on another instance started the chat (`a2a/conversation/hosted-turn.ts`, which also force-loads `remote-agent-writing` for that chat) |
| Job context | model tail | the active job, orchestration agents |
| `Todo: N open (M in progress).`, one line while any item of the chat's todo list is pending or in progress, and nothing once none is; never the list, which the `todo` tool's view action gives. Once a named list has open items the line names each list with its count, hidden ones too: `Todo: 5 open: 3 in "Market stall", 2 in "Stall checks" (hidden).` | model tail (since v4.0.33) | the session row's `todos` and `todoLists` (`agents/prompt/todo-count-section.ts`). The list survives a compaction on the row, and this line, written afresh after one with the rest of the tail, is what tells the model it is still there |
| Interrupts, in this order: open flow asks, open operator questions, recent large uploads, the low-disk safeguard directive and skill body, then the loop-break warning last | model tail (the asks, uploads and safeguard since v0.3.257, #867) | Flowdown pending asks, the operator channel's unanswered questions, the large-upload tracker, the cached safeguard state (default agent only), the failure-loop tracker |

The per-computer Sidekick lines are not in the prompt at all. A chat reads them in its transcript, as typed `sidekick-mode-changed` system entries written only when a line changes for that chat: its first turn, a connect, a disconnect or a change of access (`runtime/src/agents/prompt/sidekick-lines.ts`, `runtime/src/infra/sidekick-session-lines.ts`, #810).

Five blocks are also gated by the agent's [profile](../subsystems/agents.md#agent-profiles) (`resolveAgentPromptBlocks` in `runtime/src/agents/agent-profiles/resolve.ts`): the Cards guidance, the toolsets table, the operator card after ROLE.md, the chat-surface skills (`channel-<name>`, `ui-assistant`) and the site and project instruction files. Each gate sits on top of the rules that already decide its block, the jail's above all, and is never a way round them. Every profile allows all five except `coding`, which keeps only the instruction files.

Two exceptions. A sandboxed agent's role skills move into the shared block, ahead of host guidance, so the sandbox kernel keeps its authority. And nothing on the model tail enters the system prompt at all: each part moves within a chat (job context whenever a task transitions, the surfaces on every attach and detach, the component versions with the voice tunnel, the safeguard with disk state), and anything moving inside the cached prefix invalidates everything behind it.

## The surface a turn is read on

The channel skill (`channel-<name>`), the Cards section and the `## Runtime` footer all follow the turn's surface, and all three sit in the cached terminal block, so the surface must move only when the chat really does. `resolveTurnSurface` (`runtime/src/routing/turn-surface.ts`) is the one place the build decides it, after the tools phase returns. It returns the turn's prompt source and gateway channel, and the chat's own surface, `chatSource`, which is what a turn naming no channel (a timer, a notice, a relayed result) reads as:

- A web chat, and the main chat (the `main` agent's and the configured default agent's), are the web chat. A turn arriving on a real channel there, a pinned Telegram chat or a phone call, reads as that channel.
- A helper's chat, any `:subagent:` key (a `teammate` start, a job task, a spawned helper), reads as `subagent` until a person sends it a message and as the web chat from then on (`session_index.lastExternalUserAt`), whatever channel the relay carries. The relay hands the target run the sender's channel, so before this every helper started from a web chat read as one and loaded `channel-webchat` and the Cards section on turns nobody read. The build keeps a yes for the life of the process (`personHasWritten` in `agents/prompt/builder-hook.ts`), so a failed read never flips such a chat back for one turn.
- Any other chat is the one its key names.

That rule depends on the runtime never recording its own messages as a person's. The `agent` method classes a call that declares no provenance as `external_user` when its client is an operator with the write scope, and the runtime's in-process client is one, so every notice the runtime sends a helper declares itself: `runtimeNoticeInputProvenance` (`runtime/src/sessions/input-provenance.ts`) gives `inter_session` with a `sourceTool` (the silent-exit reminder, a job's resume, the resume after a reload, the stop a cancelled job sends its workers, a spawned helper's first task and the nudge after a gateway restart). A new runtime message into a session must declare its provenance the same way, or it marks that chat as a person's.

The Cards section renders only where a card can be seen (`turnShowsCards`): a turn read in the web chat, any turn of a chat whose own surface is the web chat, a turn from a channel cards are projected to (Telegram today), and a chat another instance opened. A known channel with no skill of its own loads the one-rule `channel-other` (`agents/prompt/skill-injections.ts`).

## The model tail

The model tail is where everything that moves within a chat goes (the ruling of 2026-09-11; #631, #867). Both provider families cache tools, then system, then messages, so one changed byte in the system block throws away every message token behind it.

The tail is two texts. `appendTrailingQuotedContext` holds whatever quotes somebody: the surfaces with the title of the tab in front, the open tabs, the shares, a job's context, a flow's and a chat's open questions, an upload's file names. In the first-run onboarding chat (`agent:main:aa:onboarding`, default non-sandboxed agent), while `BOOTSTRAP.md` is still on disk, the operator block (after all its existing withholding gates) and the agent's `name=` from `## Runtime` also leave the cached system prompt and ride in `appendTrailingQuotedContext` so saving names during setup does not rewrite the prompt cache; both return to the cached terminal block once `onboarding_complete` removes `BOOTSTRAP.md`. `appendTrailingModelContext` holds the runtime's own rules: the component versions, the conversation mode, the operator's notification mode (`Notification mode: …`, `Notification mode: none.` when the store was read with none in force, or omitted on a failed read, under `withholdsOperatorFacts`), the hosted chat's reminder, the open todo count, the disk safeguard and the loop-break warning. A new section that quotes anything goes in the first. Each is a copy of its own, compared and written on its own, the quoted one first, and in front of an entry of the runtime's own that arrived with the turn's input; a part whose text is gone gets one copy that says so. The entry names its part in `data.part`.

Which entries may go out in a provider's system role inside a conversation (Anthropic's) is declared for every type in `SYSTEM_ENTRY_ROLE_POLICY` (`runtime/src/sessions/system-entry.ts`): the runtime's own words and orders may, and any entry whose text can carry somebody else's words goes out as a user message, a phone call's start among them. Of the tail, only the rules may. The `[System message]` label in an entry's text is the same either way. A new type does not compile until it is declared.

Since v0.3.274 the tail is append-only (#888; `runtime/src/agents/pi-embedded-runner/run/attach-trailing-model-context.ts`). It is built once per attempt and reaches the model as a hidden typed `agent-turn-context` entry. Whenever pi's loop polls its steering queue right before a model call, at the start and after each batch of tool results, a copy is appended after the turn's own input if its text differs from the newest copy the model can already see. The loop keeps the copy in place for every later call of the run, and the session persists it in order, so each request is the previous one with messages appended, within a run and across runs. That keeps valid the thinking blocks of the models that bind them to the conversation before them, and it keeps the prompt cache reading through the previous run. Before, each call got a fresh copy at the end of its messages and the next call dropped it, which edited the prefix before every assistant turn of a tool loop.

A run normally writes one copy of each part. Speak back writes a second of the rules after `audio_say` has spoken, without its "speak first" block (#748), and the copy already sent stays byte-identical. The copy is recognised the same way live and after a reload (`isAgentTurnContextMessage` in `runtime/src/agents/system-message-context.ts`). It is never merged into the operator's message on any path, never counted as a turn by the history limit, never quoted by the session previews and never drawn in the chat. The compaction summariser leaves it out, so the first call after a compaction writes a fresh copy unless the retained trail already holds the current one. No transcript reader files it, or any other typed entry, as the operator's words (`isTypedSystemEntry` in `runtime/src/sessions/system-entry-reader.ts`).

## The three instruction scopes

`runtime/src/agents/prompt-config/instruction-files.ts` renders three scopes in a locked order.

| Scope | File | Location | Read and edited at |
|---|---|---|---|
| Site | `ALL-AGENTS.md` | the resolved state dir | Settings > Agents and data > Agents > All agents (`/agents/all`) |
| Project | `PROJECT-AGENTS.md` | the project content root, keyed by the immutable project id | Settings > Agents and data > Project > Instructions (`/project/instructions`) |
| Agent | `AGENTS.md` | the agent's workspace | the agent's own files |

None of them overrides another. All three are injected, site first and agent last, each under its own heading with its resolved path. The narrowest scope reads last and so has the final word by position, but there is no merge step and no precedence rule in code: two instructions that contradict each other are left to the model.

Each scope renders its heading and path even when the file does not exist, so an agent asked for a standing rule finds the right file without being told where; for a shared file the line says to ask through the `instructions` tool. Files are read fresh every turn, bypassing the shared file cache, because a stale read silently drops a rule just written and no single writer could be hooked. Each is limited to 25,000 characters in the prompt (`INSTRUCTION_PROMPT_MAX_CHARS` in `runtime/src/instructions/prompt-limit.ts`, the one owner of that number; the operator raised it from 20,000 on 2026-09-25): about 6,250 tokens on every turn of every agent in scope, and the three scopes stack. Every save of an always-on file over the limit is refused with code `instruction_file_too_large` and a sentence naming the size, the limit and how much to cut (operator decision of 2026-09-25): the instructions service for site and project files, and for an agent's `AGENTS.md`, `ROLE.md`, `SENTRY.md`, `BOOTSTRAP.md` and `MEMORY.md` at its workspace root `agents.files.set`, the agent page's workspace upload, `workspace_write_file`, `workspace_edit_file` and the agent's own `write` and `edit`. The agent page keeps the operator's text in the editor with the refusal. Only a file written around those paths (a shell, an older file) can be longer, and it is never cut silently (#859): the prompt keeps its first 20,000 and last 5,000 characters and marks the gap, a line above the text tells the agent which characters are missing, the gateway logs `evt=instructions.cut` once per file size, and the agent page and the instructions editor show the same sentence until the file is next saved. The project scope resolves from the session on every turn, so a chat moved between projects picks up its destination's file next turn; a lookup failure degrades to site-only rather than guessing.

Sandboxed agents and the `engram` agent are excluded and keep only their own `AGENTS.md`. One predicate, `rendersInstructionHierarchy`, governs both the builder and the `agent:bootstrap` filter, so `AGENTS.md` can neither be injected twice nor disappear.

Setting these up is agent-first, with the operator's yes for a shared file (22 Nov 2026). Ask the assistant for a standing rule and it writes its own `AGENTS.md` with ordinary file tools. For the site or project file, and the harness agents' `HARNESS-AGENTS.md`, it loads the `instructions` tool (`runtime/src/agents/tools/instructions-tool.ts`): `action=read` gives the file and its revision, and `action=edit` carries the whole new file and raises an `instructions-edit` card in the operator's chat (`runtime/src/canon/permission-requests-instructions.ts`). The card shows exactly the text that would be written, and so the text may hold no character that does not show (`runtime/src/instructions/visible-text.ts`: control and format characters such as tag characters, bidi controls and zero-width characters, separators, bare variation selectors; refused at the card and on every store write, the operator's page included, and drawn as a code point on the card if any arrive); Approve writes it once through the instruction store, only while the file is still the revision read (`runtime/src/instructions/edit-request.ts`), and No, no answer or a file changed in between write nothing. The file tools refuse the three files where they really are, after `..`, links and case (`runtime/src/instructions/locations.ts`, asked by the path policy, the Workspace tools' guard and the tool-deny hook); a file of the same name anywhere else is ordinary. `instructions.set` writes for the operator's own client only and refuses every other caller, an agent's loopback tool or an app's connection included. The pages are where the result is read and adjusted, at once. An agent's `exec` asks to confirm once on a plain direct write to the three files in every mode, as it does for the permission files (`runtime/src/infra/exec-permission-files.ts`, by their real locations). Known limit: a coding harness's own shell or write tool where no sandbox runs, and the `1p` CLI on the host with the operator's token, can still write them; the card governs Arc's own tools, methods and shell.

A fourth file, `HARNESS-AGENTS.md` (scope `harness`), sits beside `ALL-AGENTS.md` in the state dir and holds the practices every harness agent is handed at the start of a session (`agents/agent-harness/practices.ts`, `hand-over.ts`); it is not part of an ordinary agent's prompt. It is edited on the All agents page, under **Instructions for every harness agent**, through `instructions.get` and `instructions.set` with `scope: "harness"` and no project, which write at once for the operator's own client; an agent asks through the `instructions` tool, as for the other two. It is blank-is-fine: a blank save removes the file, and the hand-over leaves it out when it is missing, empty or holds only comments.

## prompt-config.json

One file per agent workspace holds the per-agent controls (`runtime/src/agents/prompt-config/config.ts`).

| Field | Effect |
|---|---|
| `basePrompt.mode` | `custom` gives the builder the whole prompt; `none` suppresses it. A file that still says `full` or `minimal`, the two modes an older build had, is read as `custom`. |
| `basePrompt.customText` | Replaces every section except the safeguard, the update directive and primary memory. |
| `bootstrap.standard` | Per-file toggles. `BOOTSTRAP.md` and `ONBOARDING.md` cannot be disabled; while `BOOTSTRAP.md` is there, the shipped `first-run-setup` skill follows it (`onboarding-skills.ts`); `SOUL.md`, `IDENTITY.md` and `TOOLS.md` are stripped whatever the file says. |
| `bootstrap.custom` | Extra workspace paths to inject. |
| `plugin.jobContext` | Job and task context for orchestration agents. |
| `plugin.skillPreload` | The whole tiered skills block. |
| `plugin.prependText`, `appendText` | Free text at either end of the terminal block. |
| `skills.forceLoaded`, `skills.hinted` | Per-agent overrides of the role defaults. For an agent of an exact profile (`coding`), additions to the profile's lists, with no shared baseline merged back. |
| `tools.forceLoaded`, `tools.hinted` | Which allowed tools get a schema or a hint row. |

`readPromptConfig` coerces any stored mode other than `none` to `custom` (`coerceToCustomMode`), and the boot's pass rewrites drifted files. The coercion is a reading of stored data, not a mode: the builder has no fallback for any other value, and `none` returns a single full stop before anything else runs. The read cache is five seconds, held on a process-wide slot because the plugin loader evaluates the module in a second graph, and invalidated on write. `prompt-config.get`, `.set`, `.defaults`, `.preview`, `.copy`, `.inspect` and `.system-prompt` back the UI.

`tools_manage` is the agent-facing writer for the last row only. Its `force`, `hint`, `remove` and `reset` actions rewrite `tools.forceLoaded` and `tools.hinted` and survive restarts. It decides which of the agent's already-permitted tools get a schema attached, never which tools the agent may call: the agent-wide allow list is the outer gate, and forcing a denied tool has no effect.

## Caching boundaries

The shared skill set is derived, not listed. `getCacheSharedSkillNames` intersects the force-loaded and hinted defaults across every ordinary role, excluding `engram`, `passthrough` and `sandbox`, so cache policy cannot drift from role configuration. A role, project or workspace override of a normally shared skill is kept out of the shared prefix, because its body may differ from the universal copy. System paths split on the same principle.

Two provider families are served by one order. One reuses exact token prefixes, so the longest common prefix wins. The other caches at content-block breakpoints, so the terminal block travels to the provider wrapper on an enumerable symbol (`runtime/src/agents/pi-embedded-runner/system-prompt-cache-context.ts`), which survives the wrapper's clone but never reaches the JSON payload, and is split into its own system block. One limit remains: tool schemas sit ahead of the system block in that hierarchy, so two agents exposing different tool counts cannot share a system cache entry even when their prompt text is byte-identical.

The message breakpoint follows two rules on the Anthropic wire. The copy of the model tail that a call introduces is marked ephemeral for that call only, so the final breakpoint sits on the operator's message on that call and on the last tool result after it; the tools and system breakpoints do not move. And a breakpoint never stays on a promoted system entry. For a model whose catalogue row sets `systemRoleMessages`, a run of typed entries that follows a user turn and precedes an assistant turn, or ends the request, goes out as `role: "system"` (`promoteTaggedAnthropicSystemRoleMessages` in `runtime/src/agents/pi-embedded-runner/anthropic-stream-wrappers.ts`). Since v0.3.275 a breakpoint on those messages moves, with its TTL, onto the last block of the user turn they follow. A promoted message's role is decided afresh on each request by what follows it, and a breakpoint on it wrote cache the next request never read; the user turn before it is sent the same way by every later request, so a run woken by a teammate's reply, a job completion or a timer caches through that turn and the next run reads it back.

A temporary experiment switch, `PLAYER_ONE_HIDE_PROMPT_CATALOGUES`, renders every hint table empty and leaves force-loaded content untouched; everything the tables list stays reachable through search.

## Reading a real prompt

Prompt capture is a debug switch, `diagnostics.promptCapture`, and it is off by default. Turn it on, send the agent a turn, and Admin > Observe (`/admin/observe`) shows what was actually sent: a read-only trace viewer behind the Development toggle on Admin > Runtime (`/admin/gateway`), with the system prompt, the last user turn, the full tool list and token counts per turn. With the switch off the runtime captures nothing, the page is not in the menu or the route table, and `observe.*` and `prompt-config.system-prompt` answer `prompt_capture_disabled`. The switch is read live, so turning it on costs no restart.

Its data comes from the `llm_input` and `llm_output` hooks (`runtime/src/sessions/llm-capture-hooks.ts`), which write one file per session plus a `latest.json` under `<stateDir>/agents/<agentId>/prompt-capture/`, served by `observe.sessions.list` and `observe.session.get`. That is the agent's state directory, beside `model-copy/`: no workspace, so no Fold indexing and no cloud sync. The newest twenty per agent survive, and anything older than thirty days does not. The capture is written twice per turn, so token counts are null on the first write and filled in when the response lands.

The Prompt sub-tab on an agent's Advanced tab (`/agents/<name>/advanced/prompt`) does not read the capture and works with the switch off: it asks `prompt-config.assemble` (`runtime/src/agents/prompt-config/assemble.ts`) for a dry run of a first turn in a new web chat, which builds the request through the real run pipeline on the model that chat would use and stops before the provider call, so nothing is sent and nothing is kept. Its headline is an estimate of what the model holds in context on each call, the system prompt plus the tools sent in full, and leaves out deferred tools: on a model with deferred loading their definitions go out with every request but stay out of the context until the agent loads one, so the tab names them apart with their own size.

## When a prompt is wrong

Read the capture rather than reasoning from the code. A whole section missing usually means the agent never reaches the terminal block. An edit that did not land is a cache question: instruction files are read fresh, bootstrap files and skill bodies go through a stat-validated cache, prompt config has a five-second window. A skill body appearing twice means a higher-precedence copy is shadowing the edited one. When cache reuse drops, compare two captures byte for byte to the first divergence, and check prompt length and process identity before blaming dynamic content.

## Related

- [Runtime overview](README.md), [Sessions and chat history](sessions.md)
- [Skills mechanism](skills.md), [Tools and tool policy](tools.md), [Configuration](configuration.md)
- [Agents and Forge](../subsystems/agents.md), [Projects](../subsystems/projects.md), [Sandboxed agents](../subsystems/sandbox.md)
- [Memory overview](../memory/README.md), [Update gate and release notes](../subsystems/update-gate.md)
- Customer pages: [Agents](https://docs.1p.dev/parts/agents/), [Organising with projects](https://docs.1p.dev/working/projects/)
