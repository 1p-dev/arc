> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Agent replies were printed to the gateway log: lane {logpriv} for {a80}

Date: 2026-10-03. Branch `lane/logpriv`, cut from `origin/lane/rc-285` at `5a750aafc`; the fix is `5e6609fb8`.

## What was seen

On `<gateway-host>` (v0.3.284, and 49 lines in v0.3.282's log) agent replies from teammate (team chat) turns appeared in the gateway log as untagged lines: raw chat text in the tenant log that admins and log tooling read. The log privacy work shipped in v0.3.261 (`runtime/src/channels/message-log-privacy.guard.test.ts`, `formatMessageLogSummary`) covered channels and the auto-reply path, not this one.

## The cause

`deliverAgentCommandResult` in `runtime/src/agents/command/delivery.ts` (the delivery step of the one agent run handler, `runtime/src/commands/agent.ts`) printed every reply payload with `runtime.log(output)` when delivery was off, and again through `onPayload` for each payload delivered to a channel; for the nested lane it printed the same text behind an `[agent:nested] session=… run=…` prefix. It is a CLI convenience: `1p agent --local` shows the reply that way.

Inside the gateway the runtime is `defaultRuntime`, whose `log` is `console.log`, so the reply went to the gateway's stdout as an untagged line. Every turn that is not a web chat send reaches the handler that way:

- through the runtime's `agent` RPC, `dispatchAgentRunFromGateway` in `runtime/src/gateway/server-methods/agent.ts`, which passes `defaultRuntime`: team chat (session input, then `subagent.run`, then the `agent` method), subagents and their announces, jobs (`api.runtime.subagent.run`), A2A peer input and hosted owner input (`deliverA2aPeerSessionInput`, `deliverA2aHostedOwnerSessionInput`), the agent-to-agent step (`agent-step.ts`, nested lane);
- directly with `defaultRuntime`: `openai-http.ts` (which the voice bot and phone lines use), `openresponses-http.ts`, `server-node-events.ts`; and the Discord voice manager with its channel runtime.

Web chat sends (`chat.send`, `dispatchInboundMessage`) never pass through `agentCommand`, which is why only teammate turns showed up on a tenant that mostly uses web chat.

## The fix

The reply is printed only when the caller sets `printReply` (`AgentCommandOpts`, `runtime/src/agents/command/types.ts`). Only the CLI's `agentCliCommand` (`runtime/src/commands/agent-via-gateway.ts`) sets it. `agentCommandFromIngress` forces it to `false`, and `AgentCommandIngressOpts` omits it, so no gateway caller can turn it on. The JSON envelope and "No reply from agent." follow the same rule. The caller still gets the payloads back. The nested-lane prefix helpers are deleted: they existed only to tag that echo in the gateway log. The CLI over the gateway prints from the RPC response on its own side, so it is unaffected.

## Tests

- `runtime/src/commands/agent.delivery.test.ts`, "chat text stays out of the process log": the delivery with the real `defaultRuntime` and `PLAYER_ONE_TEST_RUNTIME_LOG=1` (without it `defaultRuntime.log` is silent under vitest and the test passes for the wrong reason), stdout, stderr and the console captured, for a teammate turn, a subagent turn, an agent-to-agent step, an ingress turn that set json, and a turn delivered to a channel (the mock calls `onPayload` as the real delivery does). All five failed before the fix with the reply text in the output. A sixth case pins that `printReply` still prints.
- `runtime/src/commands/agent.test.ts`, "keeps a teammate turn's reply out of the gateway's process log": a teammate-shaped turn (`inter_session` provenance, `sourceTool: "teammate"`, a helper `subagent` session) through the real `agentCommandFromIngress` with `defaultRuntime`, passing `printReply: true` on purpose to show ingress ignores it. Failed before the fix.
- `runtime/src/commands/agent-via-gateway.test.ts` pins that the CLI's local run asks to print; `agent.acp.test.ts` reads the reply through `printReply`.
- `message-log-privacy.guard.test.ts` now also reads `src/agents/command`, `src/agents/team-chat`, `src/agents/session-input`, `src/a2a` and `src/voice`. It found nothing there; it would not have caught this one either (`runtime.log(output)` names no content variable), which is why the behavioural tests exist.

Keep sentinels out of ids in such tests: an assertion on `zz-logpriv` would trip on a session key containing it, and ids are allowed in logs.

## Other turn types checked

A read of every raw stdout write and every log call in the agent-turn paths (team chat, session input, subagent spawn, announce, registry and control, agent step, jobs, cron, A2A, voice and telephony, the gateway `agent` method, the HTTP endpoints, node events) found metadata only: ids, lengths, codes, error messages. The scan script is `.local/logpriv/scan-content-logs.mjs` (the guard's rules plus `message`, `reply`, `output`, `prompt`, `summary` and a bare-argument rule). `extensions/voice-call` already logs `chars=` only.

## Not done

No live check: lanes do not deploy. After the rc reaches dev-host or `<gateway-host>`, a teammate turn should add no untagged line to the gateway log. Count untagged lines around the turn's time rather than reading them.

## Current retrieval

- an internal note
