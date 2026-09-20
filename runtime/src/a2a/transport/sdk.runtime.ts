/**
 * The one module in this runtime that imports `@a2a-js/sdk` for its VALUES.
 *
 * WHY A `.runtime.ts` BOUNDARY. `runtime/AGENTS.md` forbids mixing
 * `await import("x")` with a static `import ... from "x"` for the same module
 * in a production path, and names this suffix as the way to lazy-load one. So
 * the SDK is imported statically exactly here, and every other module in the
 * feature reaches it with `await import("./sdk.runtime.js")`. A provider load,
 * a channel extension or a plugin seam that never opens an A2A conversation
 * therefore never pays for the SDK's graph, which is what
 * `src/plugin-sdk/plugin-graph-budget.test.ts` measures.
 *
 * TYPES ARE FREE AND GO DIRECT. `import type { Task } from "@a2a-js/sdk"`
 * erases at compile time and adds no edge, so the modules around this one take
 * their types from the SDK directly and only their VALUES from here. Nothing is
 * re-declared: a second spelling of `Task` would be a copy of somebody else's
 * wire format.
 *
 * WHAT IS NOT HERE. `@a2a-js/sdk/server`'s `DefaultRequestHandler`,
 * `InMemoryTaskStore` and the `AgentExecutor`/event-bus machinery. Easy's
 * inbound model is a durable session-input queue whose answer arrives later
 * through a different path, not an executor that publishes on a bus inside the
 * request; and `docs/conversations.md` forbids relying on an in-memory SDK task
 * store. `JsonRpcTransportHandler` takes any `A2ARequestHandler`, so the SDK
 * keeps the JSON-RPC framing, the parameter parsing, the serialisation and the
 * error mapping, and Easy keeps the request handler.
 */

export {
  AgentCard,
  SSE_HEADERS,
  formatSSEErrorEvent,
  formatSSEEvent,
  Message,
  Part,
  Role,
  SendMessageRequest,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
  TaskArtifactUpdateEvent,
  TaskState,
  TaskStatusUpdateEvent,
  taskStateToJSON,
} from "@a2a-js/sdk";
export { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
export { A2AError, RequestMalformedError, TaskNotFoundError, UnsupportedOperationError } from "@a2a-js/sdk/errors";
export { JsonRpcTransportHandler, ServerCallContext } from "@a2a-js/sdk/server";
