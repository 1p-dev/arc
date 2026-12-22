# agent-abort-controller

- **Source**: `src/gateway/server-methods/agent.ts`
- **Was**: `gateway-agent-abort-controller.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Registers an AbortController in `chatAbortControllers` for agent RPC runs, so that `chat.abort` can actually stop them.

## Why

The gateway has two inbound message paths:

1. **chat.send** (webchat path) -- creates an AbortController, registers it in `chatAbortControllers`, and passes `abortSignal` to the agent run. When the UI calls `chat.abort`, the handler finds the controller and aborts the run.

2. **agent** RPC (used by the UI via `gateway.request("agent", ...)`) -- calls `agentCommandFromIngress` but NEVER creates or registers an AbortController. The function `dispatchAgentRunFromGateway` in the source gets inlined by the bundler, so the agent handler directly calls `agentCommandFromIngress({...}, defaultRuntime, context.deps)`.

When the UI stop button calls `chat.abort`, it looks up `chatAbortControllers` by runId or sessionKey. Since the agent RPC never registered there, abort returns `{ aborted: false }` and the old run keeps going. It holds the session lane lock (`enqueueCommandInLane`), so the new message queues behind it. When it finally runs, the LLM sees the completed old response + new user message and gets confused.

## What it patches

Target: dist files containing the agent RPC handler's `agentCommandFromIngress` call (typically `gateway-cli-*.js`).

Handles two compiled layouts:

- **Layout A** (inlined, v2026.3.2+): The agent handler directly calls `agentCommandFromIngress({...opts..., senderIsOwner}, defaultRuntime, context.deps)`. The last property before the closing `}` is `senderIsOwner`.

- **Layout B** (wrapper function, v2026.3.8+ if not inlined): The agent handler calls `dispatchAgentRunFromGateway(params)` which internally calls `agentCommandFromIngress(params.ingressOpts, defaultRuntime, params.context.deps)`.

Three injection points:

1. Abort controller creation + registration (before the call)
2. `abortSignal` injection (into the ingress options)
3. Cleanup in `.then()` and `.catch()` callbacks

## Remove when

Upstream openclaw registers an AbortController for agent RPC runs in `src/gateway/server-methods/agent.ts`. Check: `grep 'chatAbortControllers' runtime/src/gateway/server-methods/agent.ts`.
