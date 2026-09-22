/**
 * ONE VISITOR CANNOT TELL SOMEBODY ELSE'S ID FROM ONE THAT NEVER EXISTED.
 *
 * Over the REAL route and the REAL store, for all four host-side operations a
 * stranger can reach: a send into an existing exchange, `GetTask`, `CancelTask`
 * and `SubscribeToTask`.
 *
 * WHAT "SOMEBODY ELSE'S" CAN MEAN HERE, because it is narrower than it sounds.
 * On this endpoint the ids are BEARER CAPABILITIES (`{a80}`, 2026-09-21): there
 * is no presented secret, so whoever holds visitor B's task id IS visitor B, and
 * no test can ask otherwise of a conformant endpoint. What the server CAN and
 * must refuse, identically to an id that never existed, is the ruled set:
 *
 *   - visitor A's conversation paired with visitor B's task, on a send;
 *   - B's ids presented on ANOTHER publication's link;
 *   - a stored DIGEST presented as an id, so a database read is not a hijack kit;
 *   - ids after the link was ROTATED, and a link that was SUSPENDED or CLOSED.
 *
 * EVERY CASE IS A PAIR, AND EVERY PAIR HAS A CONTROL BEFORE IT. The pair is the
 * probe beside an id that is well formed and was never issued, compared as a
 * whole HTTP answer: status, every header, and the body. The control is that the
 * same ids ARE answered on the right link first, so none of this can pass
 * against a route that simply refuses everybody.
 *
 * "TIMING CLASS", HONESTLY. It is pinned here as identical WORK and not by a
 * clock: neither refusal writes a row, queues a turn or touches the publication's
 * own row. A wall-clock comparison on a shared box would be a flake with a
 * security claim attached, which is worse than not making the claim.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetA2aOpenRouteForTests } from "../http/open-route.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { db } from "../store/rows.js";
import { createOpenPublication } from "./lifecycle.js";
import { closeOpenPublication, rotateOpenPublicationToken, suspendOpenPublication } from "./manage.js";
import {
  AGENT_CALLER,
  OPEN_TEST_ORIGIN,
  openTheLink,
  startOpenTestHarness,
  type OpenedLink,
  type OpenTestHarness,
} from "./open.test-helpers.js";
import { call, lightOpenRouteForTest, type LitOpenRoute } from "./route.test-helpers.js";
import { A2A_OPEN_ROUTE_PREFIX } from "./types.js";
import { mintA2aOpenTaskId, mintA2aOpenVisitorId, storedA2aOpenVisitorId } from "./visitor-ids.js";

type Answer = { status: number; headers: Record<string, unknown>; body: string };
type Ids = { contextId: string; taskId: string };

let harness: OpenTestHarness;
let link: OpenedLink;
let lit: LitOpenRoute;
let visits = 0;

async function rpc(token: string, method: string, params: unknown): Promise<Answer> {
  const answer = await call({
    method: "POST",
    url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`,
    // ONE request id for every probe, so two bodies that differ, differ in substance.
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return { status: answer.status, headers: answer.headers, body: answer.body };
}

const messageWith = (ids: Partial<Ids>, messageId = "m-probe") => ({
  message: {
    // A FIXED message id for every PROBE, for the same reason as the fixed
    // request id. A visitor's first message has its own, so a probe into that
    // conversation is not a redelivery of the message that opened it.
    messageId,
    role: "ROLE_USER",
    parts: [{ text: "do you ship to Spain?" }],
    ...(ids.contextId ? { contextId: ids.contextId } : {}),
    ...(ids.taskId ? { taskId: ids.taskId } : {}),
  },
  // These cases are about the TASK a send opens and who may name it, so the
  // send does not wait for the agent's answer inside the request.
  configuration: { returnImmediately: true },
});

/** The four operations, each as one probe of a pair of ids on one link. */
const OPERATIONS: ReadonlyArray<{ name: string; probe: (token: string, ids: Ids) => Promise<Answer> }> = [
  { name: "SendMessage", probe: (token, ids) => rpc(token, "SendMessage", messageWith(ids)) },
  { name: "GetTask", probe: (token, ids) => rpc(token, "GetTask", { id: ids.taskId }) },
  { name: "CancelTask", probe: (token, ids) => rpc(token, "CancelTask", { id: ids.taskId }) },
  { name: "SubscribeToTask", probe: (token, ids) => rpc(token, "SubscribeToTask", { id: ids.taskId }) },
];

/** A visitor's first message, and the ids the server gave them. */
async function visit(token: string): Promise<Ids> {
  const answer = await rpc(token, "SendMessage", messageWith({}, `m-first-${(visits += 1)}`));
  const parsed = JSON.parse(answer.body) as { result?: Record<string, unknown> };
  const task = (parsed.result?.task ?? parsed.result) as { id?: string; contextId?: string } | undefined;
  if (!task?.id || !task.contextId) {
    throw new Error(`a first message was not answered with a task: ${answer.body}`);
  }
  return { contextId: task.contextId, taskId: task.id };
}

/** Well formed, 256 bits a half, and never issued by anybody. */
function neverIssued(): Ids {
  const contextId = mintA2aOpenVisitorId().id;
  return { contextId, taskId: mintA2aOpenTaskId(contextId).id };
}

/** Everything a refusal could have spent: the conversations, the tasks and the link's own row. */
const ledger = (): string =>
  JSON.stringify({
    contexts: db().prepare("SELECT * FROM a2a_contexts").all(),
    tasks: db().prepare("SELECT * FROM a2a_tasks").all(),
    links: db().prepare("SELECT * FROM a2a_open_publications").all(),
  });

/**
 * Was the call ANSWERED? Defined by what an answer HAS, not by what a refusal
 * lacks, because the two refusal shapes differ: a refused call is a JSON-RPC
 * body with an `error` member, and a refused STREAM is `event: error` followed
 * by a bare `{"code","message"}` with no `error` key at all. The first version
 * of this predicate looked only for the key, read every refused stream as an
 * answer, and turned three correct refusals into three red cases.
 */
const answered = (answer: Answer): boolean =>
  answer.status === 200 &&
  answer.body.includes('"result"') &&
  !answer.body.includes('"error"') &&
  !answer.body.includes("event: error");

/** Open a SECOND publication, of a second jailed agent, on the same instance. */
async function openAnotherLink(agentId: string): Promise<OpenedLink> {
  const publication = await upsertA2aPublishedAgent({ hostPeerId: harness.selfPeerId, hostAgentId: agentId });
  const created = await createOpenPublication({
    publicationId: publication.publicationId,
    origin: OPEN_TEST_ORIGIN,
    caller: AGENT_CALLER,
  });
  if (!created.ok || !created.opened) {
    throw new Error("the second link did not open");
  }
  return { token: created.token, url: created.url, grantId: created.grant.grantId };
}

beforeEach(async () => {
  harness = await startOpenTestHarness({
    prefix: "a2a-open-isolation-",
    extraAgents: [{ id: "helpbot", sandbox: { mode: "all" } }],
  });
  process.env.EASY_GATEWAY_PUBLIC_URL = "https://acme.example";
  link = await openTheLink(harness);
  lit = lightOpenRouteForTest();
});

afterEach(() => {
  resetA2aOpenRouteForTests();
  delete process.env.EASY_GATEWAY_PUBLIC_URL;
  harness.dispose();
});

describe("the control the rest of this file stands on", () => {
  it("answers a visitor all four operations on their OWN ids, on their own link", async () => {
    const mine = await visit(link.token);
    for (const operation of OPERATIONS) {
      expect(answered(await operation.probe(link.token, mine)), `${operation.name} refused a visitor its own ids`).toBe(
        true,
      );
    }
  });
});

describe("somebody else's id and an id that never existed are one answer", () => {
  for (const operation of OPERATIONS) {
    it(`${operation.name}: another PUBLICATION's ids, on this link`, async () => {
      const other = await openAnotherLink("helpbot");
      const theirs = await visit(other.token);
      // THE CONTROL: those ids are live, on the link that issued them.
      expect(answered(await operation.probe(other.token, theirs))).toBe(true);

      const before = ledger();
      const queuedBefore = lit.delivered.length;
      const foreign = await operation.probe(link.token, theirs);
      const unknown = await operation.probe(link.token, neverIssued());

      // THE PROPERTY FIRST, so a red predicate can never stop it being checked.
      expect(foreign).toEqual(unknown);
      expect(answered(foreign)).toBe(false);
      // IDENTICAL WORK, which is what "timing class" and "budget effect" mean
      // where a clock cannot be trusted: nothing written, nothing queued, and
      // the link's own row untouched, by either.
      expect(ledger()).toBe(before);
      expect(lit.delivered).toHaveLength(queuedBefore);
    });

    it(`${operation.name}: a stored DIGEST presented as the id`, async () => {
      const mine = await visit(link.token);
      const taskSecret = mine.taskId.slice(mine.contextId.length + 1);
      const asStored: Ids = {
        contextId: storedA2aOpenVisitorId(mine.contextId) ?? "",
        taskId: `${storedA2aOpenVisitorId(mine.contextId)}.${storedA2aOpenVisitorId(taskSecret)}`,
      };
      // The digests are REAL: they are what the rows hold. That is the control.
      expect(ledger()).toContain(asStored.contextId);

      const before = ledger();
      const fromTheDatabase = await operation.probe(link.token, asStored);
      const unknown = await operation.probe(link.token, neverIssued());
      expect(fromTheDatabase).toEqual(unknown);
      expect(answered(fromTheDatabase)).toBe(false);
      expect(ledger()).toBe(before);
    });

    it(`${operation.name}: ids issued before the link was ROTATED, on the new address`, async () => {
      const mine = await visit(link.token);
      expect(answered(await operation.probe(link.token, mine))).toBe(true);

      const rotated = await rotateOpenPublicationToken({
        publicationId: harness.publicationId,
        origin: OPEN_TEST_ORIGIN,
        caller: AGENT_CALLER,
      });
      if (!rotated.ok) {
        throw new Error(`rotate refused: ${rotated.reason}`);
      }
      const stale = await operation.probe(rotated.token, mine);
      const unknown = await operation.probe(rotated.token, neverIssued());
      expect(stale).toEqual(unknown);
      expect(answered(stale)).toBe(false);
      // And the new address is a working link, not one that refuses everybody.
      expect(answered(await operation.probe(rotated.token, await visit(rotated.token)))).toBe(true);
    });
  }

  it("SendMessage: visitor A's conversation with visitor B's task, on ONE link", async () => {
    const a = await visit(link.token);
    const b = await visit(link.token);
    const before = ledger();
    const mixed = await rpc(link.token, "SendMessage", messageWith({ contextId: a.contextId, taskId: b.taskId }));
    const unknown = await rpc(
      link.token,
      "SendMessage",
      messageWith({ contextId: a.contextId, taskId: mintA2aOpenTaskId(a.contextId).id }),
    );
    expect(mixed).toEqual(unknown);
    expect(answered(mixed)).toBe(false);
    expect(ledger()).toBe(before);
  });
});

describe("a link that was rotated away, suspended or closed answers like one that never existed", () => {
  const ENDINGS: ReadonlyArray<{ name: string; end: () => Promise<{ ok: boolean }> }> = [
    {
      name: "rotated away (the OLD address)",
      end: () =>
        rotateOpenPublicationToken({
          publicationId: harness.publicationId,
          origin: OPEN_TEST_ORIGIN,
          caller: AGENT_CALLER,
        }),
    },
    {
      name: "suspended",
      end: () => suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER }),
    },
    { name: "closed", end: () => closeOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER }) },
  ];

  for (const ending of ENDINGS) {
    it(`${ending.name}: all four operations, with the visitor's own live ids`, async () => {
      const mine = await visit(link.token);
      expect((await ending.end()).ok).toBe(true);
      const neverALink = mintA2aOpenVisitorId().id;
      // THE BUDGET HALF, asked where chunk A's review found a write per request
      // (A3): a KNOWN token naming an ended link must spend no more than a token
      // that names nothing, which is no row at all.
      const before = ledger();
      const queuedBefore = lit.delivered.length;
      for (const operation of OPERATIONS) {
        const ended = await operation.probe(link.token, mine);
        const unknownLink = await operation.probe(neverALink, mine);
        expect(ended, `${operation.name} tells a ${ending.name} link from one that never existed`).toEqual(unknownLink);
        expect(answered(ended), `${operation.name} was answered on a link that was ${ending.name}`).toBe(false);
      }
      expect(ledger(), `a ${ending.name} link's refusals wrote to the database`).toBe(before);
      expect(lit.delivered).toHaveLength(queuedBefore);
    });
  }
});
