import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Role, SendMessageRequest, TaskState } from "@a2a-js/sdk";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { replyFromScript, startDeterministicPeer } from "./peer.mjs";

// Transport feasibility only: this fixture is not a Player One endpoint or an auth implementation.
const textPart = (text) => ({ text });
const request = (text, route = {}, parts = []) =>
  SendMessageRequest.fromJSON({
    message: {
      messageId: randomUUID(),
      role: Role.ROLE_USER,
      parts: [textPart(text), ...parts],
      ...route,
    },
  });
const callOptions = () => ({ signal: AbortSignal.timeout(5000) });
const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory()] });

// The first request after a peer restarts on the same host:port can fail on a
// keep-alive socket pooled to the DEAD process -- a `TypeError: fetch failed`
// that says nothing about the new one. Poll the card until it answers.
async function waitForCard(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await fetch(`${url}/.well-known/agent-card.json`)
      .then((response) => response.ok)
      .catch(() => false);
    if (ok) {
      return;
    }
    assert.ok(Date.now() < deadline, `peer never served its card at ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The peer itself lives in peer.mjs so the integration harness starts the same
// one; this file keeps only the node:test lifecycle around it.
async function peer(t, reply) {
  const started = await startDeterministicPeer({ reply });
  t.after(async () => {
    await started.close();
  });
  return { url: started.url, received: started.received, client: await factory.createFromUrl(started.url) };
}

test(
  "a question, its answer and a later task retain one context",
  { timeout: 15000 },
  async (t) => {
    const { client, received } = await peer(t, (_context, turn) =>
      turn === 1
        ? { state: TaskState.TASK_STATE_INPUT_REQUIRED, text: "Which file?" }
        : { text: `Reply ${turn}` },
    );
    const question = await client.sendMessage(request("Prepare a summary"), callOptions());
    assert.equal(question.status.state, TaskState.TASK_STATE_INPUT_REQUIRED);
    assert.equal(question.status.message.parts[0].content.value, "Which file?");
    assert.ok(question.contextId);
    const route = { contextId: question.contextId, taskId: question.id };
    const answer = await client.sendMessage(request("The attached report", route), callOptions());
    assert.equal(answer.id, question.id);
    assert.equal(answer.contextId, question.contextId);
    assert.equal(answer.status.state, TaskState.TASK_STATE_COMPLETED);

    const later = await client.sendMessage(
      request("Next question", { contextId: question.contextId }),
      callOptions(),
    );
    assert.notEqual(later.id, question.id);
    assert.equal(later.contextId, question.contextId);
    assert.equal(later.status.message.contextId, question.contextId);
    assert.equal(later.status.message.role, Role.ROLE_AGENT);
    assert.equal(later.status.message.parts[0].content.value, "Reply 3");
    assert.equal(received.length, 3);
  },
);

test(
  "a new client resumes a context while a separate chat stays separate",
  { timeout: 15000 },
  async (t) => {
    const { client, url } = await peer(t, () => ({ text: "Received" }));
    const first = await client.sendMessage(request("Chat one"), callOptions());
    const separate = await client.sendMessage(request("Chat two"), callOptions());
    assert.notEqual(separate.contextId, first.contextId);

    const reconnected = await factory.createFromUrl(url);
    const resumed = await reconnected.sendMessage(
      request("Continue", { contextId: first.contextId }),
      callOptions(),
    );
    assert.equal(resumed.contextId, first.contextId);
    assert.notEqual(resumed.id, first.id);
    const retained = await reconnected.getTask({ id: first.id }, callOptions());
    assert.equal(retained.contextId, first.contextId);
    assert.equal(retained.status.state, TaskState.TASK_STATE_COMPLETED);
  },
);

test(
  "file bytes cross HTTP in both directions with streamed artifact and status events",
  { timeout: 15000 },
  async (t) => {
    const bytes = Buffer.from([0, 255, 10, 13, 128, 42]);
    const { client, received } = await peer(t, (context) => ({
      text: "File received",
      fileParts: context.userMessage.parts.filter((part) => part.content?.$case === "raw"),
    }));
    const upload = {
      raw: bytes.toString("base64"),
      filename: "sample.bin",
      mediaType: "application/octet-stream",
    };
    const events = [];
    for await (const event of client.sendMessageStream(
      request("Return this file", {}, [upload]),
      callOptions(),
    )) {
      events.push(event.payload);
    }
    assert.deepEqual(
      events.map((event) => event.$case),
      ["task", "artifactUpdate", "statusUpdate"],
    );
    assert.deepEqual(Buffer.from(received[0].parts[1].content.value), bytes);
    const [task, artifact, status] = events.map((event) => event.value);
    const returned = artifact.artifact.parts[0];
    assert.deepEqual(Buffer.from(returned.content.value), bytes);
    assert.equal(returned.filename, upload.filename);
    assert.equal(returned.mediaType, upload.mediaType);
    assert.equal(artifact.contextId, task.contextId);
    assert.equal(artifact.taskId, task.id);
    assert.equal(artifact.lastChunk, true);
    assert.equal(status.contextId, task.contextId);
    assert.equal(status.status.state, TaskState.TASK_STATE_COMPLETED);
    assert.equal(status.status.message.parts[0].content.value, "File received");
    const retained = await client.getTask({ id: task.id }, callOptions());
    assert.deepEqual(Buffer.from(retained.artifacts[0].parts[0].content.value), bytes);
  },
);

test(
  "a peer restarted at the same URL keeps its address and loses every task, so a continued context starts empty",
  { timeout: 20000 },
  async (t) => {
    // The harness restarts a peer to test "it came back" (runtime/test/a2a).
    // What that does to a conversation can only be asserted here, where a real
    // A2A client exists, and the answer is not the comfortable one: the address
    // returns, the tasks do not, and continuing by contextId SUCCEEDS on a new
    // and empty task rather than failing. Anything relying on a peer's memory
    // of a context has to carry that memory itself.
    let peer = await startDeterministicPeer({ reply: replyFromScript([{ text: "before" }]) });
    t.after(async () => {
      await peer.close();
    });
    const port = Number(new URL(peer.url).port);
    const client = await factory.createFromUrl(peer.url);
    const before = await client.sendMessage(request("Start something"), callOptions());
    assert.equal(before.status.state, TaskState.TASK_STATE_COMPLETED);
    assert.equal(before.status.message.parts[0].content.value, "before");

    await peer.close();
    peer = await startDeterministicPeer({ reply: replyFromScript([{ text: "after" }]), port });
    assert.equal(Number(new URL(peer.url).port), port);
    await waitForCard(peer.url);

    const reconnected = await factory.createFromUrl(peer.url);
    await assert.rejects(
      async () => await reconnected.getTask({ id: before.id }, callOptions()),
      /Task not found/,
      "a task from before the restart must not resolve",
    );
    await assert.rejects(
      async () =>
        await reconnected.sendMessage(
          request("Resume the task", { contextId: before.contextId, taskId: before.id }),
          callOptions(),
        ),
      /Task not found/,
      "naming the old task must fail rather than start a different one",
    );

    // The quiet one. Same contextId, accepted, new task, and the peer answers
    // its FIRST scripted turn -- so nothing before the restart is in scope.
    const continued = await reconnected.sendMessage(
      request("Carry on", { contextId: before.contextId }),
      callOptions(),
    );
    assert.equal(continued.contextId, before.contextId);
    assert.notEqual(continued.id, before.id);
    assert.equal(continued.status.state, TaskState.TASK_STATE_COMPLETED);
    assert.equal(continued.status.message.parts[0].content.value, "after");
  },
);
