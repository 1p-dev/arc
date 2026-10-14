/**
 * NO VISITOR'S ID AND NO LINK'S TOKEN EVER REACHES A LOG, read off the logger
 * itself, over the REAL route, handler, ingress and reply stream.
 *
 * On this endpoint a conversation id, a task id and the token in the path are
 * all bearer capabilities, and a public endpoint refuses most of what reaches
 * it, so a careless log line would put live credentials in the journal on
 * nearly every request.
 *
 * THE SEAM IS `registerLogTransport` (`logging/logger.ts`): a production API,
 * called with every record the file logger is handed, whatever subsystem wrote
 * it. NOT the console: subsystem console logging is off under vitest, so a
 * console capture is an empty string, and every "this is absent" assertion
 * passes against an empty string while proving nothing.
 *
 * SO EVERY ABSENCE HERE HAS A PRESENCE BEFORE IT. The capture is shown to hold
 * the lines of each module on the path (the route, the handler, the shared
 * reply stream), and to hold the HANDLES those lines are allowed to carry,
 * before it is searched for what it must not hold. A sub-logger built before
 * the transport was registered would not deliver to it, and that would read
 * exactly like a clean log.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resetA2aOpenRouteForTests } from "../http/open-route.js";
import { closeOpenPublication, rotateOpenPublicationToken, suspendOpenPublication } from "./manage.js";
import {
  OPEN_TEST_ORIGIN,
  OPERATOR,
  openTheLink,
  startOpenTestHarness,
  type OpenedLink,
  type OpenTestHarness,
} from "./open.test-helpers.js";
import { call, lightOpenRouteForTest, type LitOpenRoute } from "./route.test-helpers.js";
import { a2aOpenTokenHandle } from "./token.js";
import { A2A_OPEN_ROUTE_PREFIX } from "./types.js";
import {
  a2aOpenVisitorIdHandle,
  mintA2aOpenTaskId,
  mintA2aOpenVisitorId,
  storedA2aOpenVisitorId,
} from "./visitor-ids.js";

let logDirectory: string;
let unregister: () => void;
const records: string[] = [];

let harness: OpenTestHarness;
let link: OpenedLink;
let lit: LitOpenRoute;

const captured = (): string => records.join("\n");

async function rpc(method: string, params: unknown, token = link.token): Promise<string> {
  const answer = await call({
    method: "POST",
    url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return answer.body;
}

const message = (fields: Record<string, unknown> = {}) => ({
  message: {
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    role: "ROLE_USER",
    parts: [{ text: "do you ship to Spain?" }],
    ...fields,
  },
  // The visit below needs tasks that are still in flight, so no send waits for
  // the agent's answer inside the request.
  configuration: { returnImmediately: true },
});

function taskOf(body: string): { id: string; contextId: string } {
  const parsed = JSON.parse(body) as { result?: { task?: unknown } & Record<string, unknown> };
  if (!parsed.result) {
    throw new Error(`expected a task and got ${body}`);
  }
  return (parsed.result.task ?? parsed.result) as { id: string; contextId: string };
}

beforeAll(() => {
  // BEFORE the first line any module on this path writes: a sub-logger takes
  // its transports from the base logger when it is built, which is on its
  // first line.
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-open-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregister();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  records.length = 0;
  harness = await startOpenTestHarness({ prefix: "a2a-open-log-" });
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = OPEN_TEST_ORIGIN;
  link = await openTheLink(harness);
  lit = lightOpenRouteForTest();
});

afterEach(() => {
  resetA2aOpenRouteForTests();
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  harness.dispose();
});

describe("what the journal holds after a stranger has tried everything", () => {
  it("names a link and a visitor by an 8-hex handle of a digest, and never by anything that admits", async () => {
    lit.script = [
      { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: "Yes, within five days." }] } },
      { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
    ];
    // A WHOLE VISIT: a streamed first message, a second one, a read, a
    // resubscribe and a cancel, all on ids the server issued.
    const streamed = await rpc("SendStreamingMessage", message());
    const first = (
      JSON.parse(
        streamed
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice(5) ?? "{}",
      ) as {
        result: { task: { id: string; contextId: string } };
      }
    ).result.task;
    lit.script = [{ kind: "settled", reason: "turn_settled" }];
    const second = taskOf(await rpc("SendMessage", message({ contextId: first.contextId })));
    await rpc("GetTask", { id: second.id });
    await rpc("SubscribeToTask", { id: second.id });
    // A task still in flight, because cancelling a finished one stops nothing
    // and so says nothing.
    const third = taskOf(await rpc("SendMessage", message({ contextId: first.contextId })));
    await rpc("CancelTask", { id: third.id });
    expect(lit.stopped).toHaveLength(1);

    // EVERY REFUSAL AN ID CAN EARN, on all four operations.
    const other = taskOf(await rpc("SendMessage", message()));
    const neverIssued = mintA2aOpenTaskId(first.contextId).id;
    await rpc("SendMessage", message({ contextId: first.contextId, taskId: other.id }));
    await rpc("SendMessage", message({ contextId: mintA2aOpenVisitorId().id }));
    await rpc("SendMessage", message({ contextId: "1" }));
    for (const method of ["GetTask", "CancelTask", "SubscribeToTask"]) {
      await rpc(method, { id: neverIssued });
      await rpc(method, { id: `${other.contextId}.${first.id.slice(first.contextId.length + 1)}` });
    }

    // EVERY WAY A LINK STOPS ANSWERING, each knocked on with its real token.
    const neverMinted = `${link.token.slice(0, -4)}AAAA`;
    await rpc("SendMessage", message(), neverMinted);
    await suspendOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR });
    await rpc("SendMessage", message({ contextId: first.contextId }));
    const rotated = await rotateOpenPublicationToken({
      publicationId: harness.publicationId,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    if (!rotated.ok) {
      throw new Error(`rotate refused: ${rotated.reason}`);
    }
    await rpc("SendMessage", message());
    await closeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR });
    await rpc("SendMessage", message(), rotated.token);

    const journal = captured();

    // ---- PRESENT, FIRST -------------------------------------------------
    // The route's own line, the handler's refusal, the handler's cancel, and a
    // line of the SHARED reply stream: each module on the path delivered here.
    expect(journal).toContain("evt=a2a_refused stage=open_admission");
    expect(journal).toContain("reason=unknown_exchange");
    expect(journal).toContain("evt=a2a_open_cancel_requested");
    // The shared generator's line carries the task's DIGEST, which is what it
    // was handed and is not a capability (ruled): presenting one is refused.
    expect(journal).toContain(`evt=a2a_task_completed_silent`);
    expect(journal).toContain(`task=${storedA2aOpenVisitorId(second.id.slice(second.contextId.length + 1))}`);
    // AND THE HANDLES THEY ARE ALLOWED TO CARRY ARE THERE, so an operator can
    // still match a line to a link and a visitor.
    expect(journal).toContain(`link=${a2aOpenTokenHandle(link.token)}`);
    const cancelledDigest = storedA2aOpenVisitorId(third.id.slice(third.contextId.length + 1));
    expect(journal).toContain(
      `evt=a2a_open_cancel_requested link=${a2aOpenVisitorIdHandle(cancelledDigest ?? undefined)}`,
    );

    // ---- ABSENT ---------------------------------------------------------
    const secrets: Array<[string, string]> = [
      ["the link's token", link.token],
      ["the rotated token", rotated.token],
      ["a token nobody minted", neverMinted],
      ["the first visitor's conversation id", first.contextId],
      ["the first visitor's task secret", first.id.slice(first.contextId.length + 1)],
      ["the second task's secret", second.id.slice(second.contextId.length + 1)],
      ["the cancelled task's secret", third.id.slice(third.contextId.length + 1)],
      ["the other visitor's conversation id", other.contextId],
      ["the other visitor's task secret", other.id.slice(other.contextId.length + 1)],
      ["a task id nobody issued", neverIssued.slice(first.contextId.length + 1)],
    ];
    for (const [what, secret] of secrets) {
      expect(secret.length, what).toBeGreaterThanOrEqual(40);
      expect(journal.includes(secret), `${what} is in the log`).toBe(false);
    }
    // Nor what a visitor typed, in any line this path writes.
    expect(journal).not.toContain("do you ship to Spain?");
  });
});

describe("how many lines a refused admission costs (public endpoint review, N4)", () => {
  it("writes ONE line per refused request, carrying the operator's reason and the link's handle", async () => {
    // A stranger knocking with made-up tokens, and a known link once suspended.
    const madeUp = [1, 2, 3].map((index) => `${link.token.slice(0, -4)}AAA${index}`);
    for (const token of madeUp) {
      await rpc("SendMessage", message(), token);
    }
    await suspendOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR });
    await rpc("SendMessage", message());

    const lines = records.filter((record) => record.includes("evt=a2a_refused stage=open_admission"));
    // PRESENT, FIRST: one line each, and each is the one worth having.
    expect(lines).toHaveLength(madeUp.length + 1);
    for (const token of [...madeUp, link.token]) {
      expect(
        lines.filter((line) => line.includes(`link=${a2aOpenTokenHandle(token)}`)),
        token,
      ).toHaveLength(1);
    }
    expect(lines.filter((line) => line.includes("reason=unknown_open_token"))).toHaveLength(madeUp.length);
    expect(lines.filter((line) => line.includes("reason=publication_suspended"))).toHaveLength(1);
    // And the wire's one token, which says nothing an operator needs, is not a line of its own.
    expect(lines.filter((line) => line.includes("reason=unknown_open_publication"))).toEqual([]);
  });
});
