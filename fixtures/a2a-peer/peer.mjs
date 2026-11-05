/**
 * The deterministic A2A peer, as a fixture the integration harness can start
 * beside a runtime instance.
 *
 * It lives here rather than under `runtime/` because `@a2a-js/sdk` is pinned in
 * this directory's own `package.json` and lockfile. Section 01 owns whether the
 * runtime takes that dependency for production; a test fixture must not decide
 * it, so the harness starts this peer as a separate process (`peer-process.mjs`)
 * and Node resolves the SDK from `fixtures/a2a-peer/node_modules`. A separate process is
 * also the shape the real thing has, and killing it is the "peer down" fault.
 *
 * Transport feasibility only: anonymous access, an in-memory task store, no
 * pairing and no authorisation. It is never mounted in the gateway.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  AgentCard,
  Message,
  Part,
  Role,
  Task,
  TaskArtifactUpdateEvent,
  TaskState,
  TaskStatusUpdateEvent,
} from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import express from "express";

const textPart = (text) => ({ text });

/** The task states a scripted step may ask for, by the name a scenario writes. */
export const SCRIPT_STATES = {
  completed: TaskState.TASK_STATE_COMPLETED,
  "input-required": TaskState.TASK_STATE_INPUT_REQUIRED,
  failed: TaskState.TASK_STATE_FAILED,
  rejected: TaskState.TASK_STATE_REJECTED,
  "auth-required": TaskState.TASK_STATE_AUTH_REQUIRED,
};

/**
 * A `reply` built from a JSON-serialisable script, so a scenario can drive this
 * peer across a process boundary.
 *
 * A turn past the end of the script answers `failed` and says so: a scenario
 * that overruns its script has stopped being deterministic, and a stand-in
 * reply would let it pass on something nobody wrote.
 */
export function replyFromScript(script) {
  const steps = Array.isArray(script) ? script : [];
  return (context, turn) => {
    const step = steps[turn - 1];
    if (!step) {
      return { state: SCRIPT_STATES.failed, text: `no scripted reply for turn ${turn}` };
    }
    const state = step.state ? SCRIPT_STATES[step.state] : undefined;
    if (step.state && state === undefined) {
      return { state: SCRIPT_STATES.failed, text: `unknown scripted state "${step.state}"` };
    }
    return {
      ...(state === undefined ? {} : { state }),
      text: step.text ?? "",
      ...(step.echoFiles
        ? { fileParts: context.userMessage.parts.filter((part) => part.content?.$case === "raw") }
        : {}),
    };
  };
}

/**
 * Start the peer on loopback at an ephemeral port by default.
 *
 * `reply(context, turn)` returns `{ text, state?, fileParts? }`; `turn` counts
 * the messages this peer has received, one-based, so a test scripts by turn
 * rather than by parsing what arrived. `control` mounts a read-only
 * `/__control/received` for an out-of-process caller.
 */
export async function startDeterministicPeer(options = {}) {
  const {
    reply,
    name = "A2A proof fixture",
    description = "Deterministic localhost test peer",
    host = "127.0.0.1",
    port = 0,
    control = false,
  } = options;
  if (typeof reply !== "function") {
    throw new TypeError("startDeterministicPeer needs a reply function (see replyFromScript)");
  }

  const app = express();
  const server = createServer(app);
  server.listen(port, host);
  await once(server, "listening");
  const url = `http://${host}:${server.address().port}`;

  const card = AgentCard.fromJSON({
    name,
    description,
    version: "1.0.0",
    supportedInterfaces: [{ url: `${url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: true },
    defaultInputModes: ["text/plain", "application/octet-stream"],
    defaultOutputModes: ["text/plain", "application/octet-stream"],
    skills: [{ id: "fixture", name: "Fixture", description: "Test replies", tags: ["test"] }],
  });

  const received = [];
  const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), {
    async execute(context, bus) {
      received.push(context.userMessage);
      const { taskId, contextId } = context;
      bus.publish(
        AgentEvent.task(
          Task.fromJSON({
            id: taskId,
            contextId,
            status: { state: TaskState.TASK_STATE_WORKING },
            history: [...(context.task?.history ?? []), context.userMessage].map(Message.toJSON),
          }),
        ),
      );
      const result = await reply(context, received.length);
      if (result.fileParts?.length) {
        bus.publish(
          AgentEvent.artifactUpdate(
            TaskArtifactUpdateEvent.fromJSON({
              taskId,
              contextId,
              artifact: {
                artifactId: randomUUID(),
                name: "Returned file",
                parts: result.fileParts.map(Part.toJSON),
              },
              lastChunk: true,
            }),
          ),
        );
      }
      bus.publish(
        AgentEvent.statusUpdate(
          TaskStatusUpdateEvent.fromJSON({
            taskId,
            contextId,
            status: {
              state: result.state ?? TaskState.TASK_STATE_COMPLETED,
              message: {
                messageId: randomUUID(),
                taskId,
                contextId,
                role: Role.ROLE_AGENT,
                parts: [textPart(result.text)],
              },
            },
          }),
        ),
      );
      bus.finished();
    },
    async cancelTask() {
      throw new Error("Cancellation is outside this fixture's scope");
    },
  });

  app.use(express.json({ limit: "64kb" }));
  app.use("/.well-known/agent-card.json", agentCardHandler({ agentCardProvider: handler }));
  app.use("/a2a", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  if (control) {
    // Read-only, and only what the peer was sent: an out-of-process scenario
    // otherwise has no way to assert on what reached the peer.
    app.get("/__control/received", (_req, res) => {
      res.json({ received: received.map(Message.toJSON) });
    });
  }

  return {
    url,
    received,
    async close() {
      const closed = new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      server.closeAllConnections();
      await closed;
    },
  };
}
