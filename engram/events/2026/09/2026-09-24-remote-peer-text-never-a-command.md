> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A remote peer's text is content, never a command (#773)

Lane `{i773}` of the 2026-09-20 A2A round, branch `lane/issue-773-peer-directives`, 2026-09-24.

## The rule and its one owner

`inputProvenanceAllowsCommands(provenance)` in `runtime/src/sessions/input-provenance.ts` answers whether a turn's text may act as a command. It is false for every `remote_peer` turn: a paired A2A peer, a public link's visitor, a file transfer's notice and a coding harness over MCP all enter through the one attributed-peer door (`deliverAttributedPeerSessionInput`, `gateway/session-input-runtime.ts`) with that kind. The owner writing privately in a hosted chat is `external_user` (`A2A_HOSTED_OWNER_PROVENANCE`) and keeps their commands. The declaration is enough, with no door check, because the rule only takes something away.

Two consumers ask it:

- The `agent` method (`gateway/server-methods/agent.ts`): skips the `/new` and `/reset` match and passes `parseInlineDirectives: false` to `agentCommand`. Lane 2 of Player One MCP had built exactly this for harness turns only (`harnessTurn`); `harnessTurn` now carries only the owner switch.
- The embedded attempt (`resolveAttemptPromptOptions`, `pi-embedded-runner/run/attempt-prompt-isolation.ts`): passes `expandPromptTemplates: false` to pi's `AgentSession.prompt` for a peer.

## What a peer's `/reset` and `/model` actually did before

- `/model x hello`: `extractModelDirective` (`auto-reply/model.ts`) matches `/model` ANYWHERE in the text, and `agentCommand` persisted it as the chat's `providerOverride` / `modelOverride`, then ran `hello` on the new model.
- `/reset`: NOT a reset in practice. The queue dispatches on a synthetic WRITE-scope client (`createSyntheticOperatorClient`, `gateway/server-plugins.ts`), the reset needs `operator.admin`, so the method answered `missing scope: operator.admin`, the delivery failed, retried and was dropped. The peer's message was lost rather than read. The issue's "looks like it resets the host chat" was wrong in mechanism and right that it was a command.

## The trap nobody had listed: pi's own slash layer

pi's `AgentSession.prompt(text)` defaults to `expandPromptTemplates: true`, and for a text that STARTS with `/` it runs an extension command, inlines `/skill:<name>` (the SKILL.md body plus its host file path) and expands `/<template>`. Player One's attempt called it with no options. Discovery (pi `package-manager.js`) needs no project trust for `<agentDir>/skills`, `<agentDir>/prompts` and `~/.agents/skills`, and `~/.agents/skills` is one of Player One's own skill roots (`agents/skills/refresh.ts`). `injectTimestamp` is a no-op and the speaker marker is provider-copy-only, so on an idle start a peer's raw text is what reaches `prompt`. Pinned on the real library in `attempt-prompt-commands.real-pi.test.ts`, whose operator cases prove the layer is live.

Checked and NOT a peer surface: the auto-reply directive parser (`/think`, `/verbose`, `/queue`, `/elevated`, `/status`, abort triggers) serves inbound channel messages only; `chat.send`'s `/stop` door is never reached by a peer, and a harness branches before it; a peer steered into a running turn goes through `agent.steer` (`steerEmbeddedPiMessages`), which pi does not expand; the ingress sets no `sessionOverrides`, `thinking` or `verbose`.

## Open, not changed

Read from the code, not run: the owner's own `/reset` in a hosted chat travels the same write-scope queue client (`deliverA2aHostedOwnerSessionInput`, no reset handling in `chat-append.ts`) and would be refused the same way (`missing scope`). It is theirs, so it stays a command; whether it should work there is a separate question.

## Current retrieval

- [session input delivery](../../../concepts/projects/session-input-delivery.md)
