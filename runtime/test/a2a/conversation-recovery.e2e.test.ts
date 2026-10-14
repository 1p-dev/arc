/**
 * What the person is told when the other instance stops answering, and what
 * the host's own reply proves once it is not an echo.
 *
 * Author: lane `{02c}` (section 02 chunk C). The fixture, the pairing and the
 * model harness are other lanes'; nothing here edits them beyond the one
 * scripted-reply helper.
 *
 * AND IT IS WHERE THE BOOT SWEEP IS PROVED. The recovery used to live entirely
 * in a promise the send abandons, so an importer restart lost it: this file's
 * last case now restarts BOTH instances and asserts that the exchange is closed
 * afterwards, which only the durable task row and the boot sweep can do. It is
 * deliberately not a unit test with a reopened database: what has to be shown
 * is that a real process, which keeps no module memory across the restart,
 * still finishes what it started.
 *
 * THE CASE THAT BITES is `the host goes away mid-turn and the chat says so`.
 * Before chunk C, three separate paths ended with the person's message in the
 * chat and nothing else, for ever: a send whose response was lost, a host turn
 * that outlived the peer's deadline, and a stream that dropped mid-answer. Two
 * real instances are what it takes to show the third one honestly, because
 * killing a gateway mid-turn is a fault you cannot fake in process: the socket
 * really goes, the task row really survives on the other side, and the
 * importer really has to decide what to say about it.
 *
 * WHAT IS PROVED HERE AND WHAT IS PROVED ELSEWHERE, said plainly rather than
 * implied. The FOUR states and the exactly-once recovery are pinned over a real
 * socket in `src/a2a/transport/recovery.round-trip.test.ts` (two real HTTP
 * endpoints, the real route, the real client, the real authorisation) and as a
 * state machine in `src/a2a/conversation/outbound.test.ts`. The ten-minute
 * deadline's own behaviour is pinned there too. Neither is re-run here: the
 * deadline would cost this suite ten minutes of wall clock for a fact already
 * held, and a stream cannot be dropped mid-flight between two full instances
 * without interposing a proxy, which the key binding correctly refuses.
 *
 * THE HOST'S ANSWER IS A SEND. A shared chat is a team chat (operator,
 * 2026-09-21): the agent reaches the other side only by a `teammate` send to
 * the hosted chat's own key, and whatever it says in prose stays with its
 * operator. So the first case's reply is `exchangeBySend`'s, the held turn of
 * the last case is a held SEND, and the first case is also where this file
 * shows that the prose stayed.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { waitForProvisionedAgent } from "./player-one-instance.js";
import { putHarnessScenario, waitForResponsiveInstance } from "./harness-provider.js";
import {
  exchangeBySend,
  hostedChatText,
  importerSideText,
  startPairedConversation,
  unfinishedImporterExchanges,
  type PairedConversation,
} from "./paired-conversation.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";

const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

type HistoryRow = {
  role?: string;
  provenance?: { kind?: string };
  content?: string | Array<{ type?: string; text?: string }>;
  [key: string]: unknown;
};

async function history(params: { which: "requester" | "owner"; sessionKey: string }): Promise<HistoryRow[]> {
  const instance = params.which === "requester" ? paired.requester : paired.owner;
  const reply = await instance.rpc<{ messages?: HistoryRow[] }>("chat.history", {
    sessionKey: params.sessionKey,
    limit: 100,
  });
  return reply.messages ?? [];
}

/** The text a row carries, whichever shape its writer used. */
function textOf(rows: HistoryRow[]): string {
  return rows
    .flatMap((row) => {
      const content = row.content;
      if (typeof content === "string") {
        return [content];
      }
      return Array.isArray(content) ? content.map((part) => part?.text ?? "") : [];
    })
    .join("\n");
}

/**
 * The typed delivery notices in the importer's chat, oldest first.
 *
 * Matched on the SENTENCES the runtime writes rather than on a metadata field,
 * because what this file is about is what a person reads.
 */
function deliveryNotices(rows: HistoryRow[]): string[] {
  const wanted = [
    "has not been confirmed yet",
    "cannot be established",
    "did not reach the other instance",
    "did reach the other instance after all",
  ];
  const found: string[] = [];
  for (const row of rows) {
    const text = textOf([row]);
    const hit = wanted.find((sentence) => text.includes(sentence));
    if (hit) {
      found.push(hit);
    }
  }
  return found;
}

/**
 * Poll the importer's chat until it says something NEW about a message.
 *
 * `after` is what the chat already held, and it is load-bearing: this chat
 * accumulates notices across cases, so a wait that returned as soon as ANY
 * notice existed would return the previous case's and pass vacuously. It is the
 * same instrument failure as a poller that renders a failed read as an
 * unchanged value -- it reports success while telling you nothing.
 */
async function waitForDeliveryNotice(params: { deadlineMs: number; after: number }): Promise<string[]> {
  const until = Date.now() + params.deadlineMs;
  let seen: string[] = [];
  while (Date.now() < until) {
    try {
      seen = deliveryNotices(await history({ which: "requester", sessionKey: paired.directChatKey }));
      if (seen.length > params.after) {
        return seen.slice(params.after);
      }
    } catch {
      // A socket that went away is a retry, not an answer.
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return seen.slice(params.after);
}

/** How many delivery notices this chat already holds. The baseline for a wait. */
async function deliveryNoticeCount(): Promise<number> {
  return deliveryNotices(await history({ which: "requester", sessionKey: paired.directChatKey })).length;
}

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS, names: ["host", "importer"], capture: false });
}, SUITE_TIMEOUT_MS);

let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  await paired?.stop({ keepHome: anyCaseFailed });
});

describe("what the chat says when the other instance stops answering", () => {
  it(
    "answers with a nonce of its own, which is what lets the reply direction be read at all",
    async () => {
      // The control for everything below, and the fixture the privacy claim
      // needed: the host's reply is SCRIPTED, so it repeats nothing of the ask.
      // It is a SEND, which is the only thing that crosses.
      const { ask, sent, closing } = await exchangeBySend(paired, { label: "nonce" });

      const assistantRows = (await history({ which: "requester", sessionKey: paired.directChatKey })).filter(
        (row) => row.role === "assistant",
      );
      const back = assistantRows.filter((row) => textOf([row]).includes(sent));
      expect(back, "the scripted send is not in the chat, so there is nothing to assert about").toHaveLength(1);

      // The reply carries the host's nonce and NOT the question, so the two
      // directions are separable: what came back is the host's own speech.
      expect(textOf(back), "the reply repeats the ask, so it proves nothing about the projection").not.toContain(ask);

      // AND IT IS THE ONLY THING THAT CAME BACK. The chat also saw an EARLIER
      // exchange, the fixture's opening message, which the host's agent answered
      // unscripted and in prose. While a reply was whatever the agent said, that
      // row crossed too, restating the host's own `[system] time: ... [/system]`
      // entry, and this case had to look at the scripted row alone. Prose stays
      // with the host's operator now, so every assistant row here is a send, and
      // this file has made one.
      expect(assistantRows.map((row) => textOf([row]).trim()).filter(Boolean)).toEqual([sent]);

      // THE NEGATIVE CONTROL: PROSE DOES NOT CROSS. The line the host's agent
      // ended its turn with is in the host's own chat and nowhere on this side,
      // read after the exchange came to rest.
      expect(await hostedChatText(paired), "the host's closing prose is not in its own chat").toContain(closing);
      expect(await importerSideText(paired), "the host's prose reached the importer").not.toContain(closing);

      // AND THE REPLY DIRECTION'S PRIVACY CAN BE ASSERTED, which is the reason
      // the fixture exists. `docs/conversations.md` states the limit: the
      // projection is an allowlist over RECORD KINDS and never over content, so
      // an agent that SENDS its own context gets it projected. The scripted
      // send repeats nothing of its input, so a forbidden word in that row is
      // the projection and nothing else.
      const backText = textOf(back).toLowerCase();
      expect(back, "the scripted reply is not in the chat, so there is nothing to assert about").toHaveLength(1);
      for (const forbidden of [
        "thinking",
        "reasoning",
        "tool_call",
        "tool_result",
        "openclawsystem",
        "[system]",
        "internal_system",
        "team-chat-guidance",
      ]) {
        expect(backText, `"${forbidden}" crossed back to the importer`).not.toContain(forbidden);
      }
      // The host's own session key is its private identifier and has no
      // business on this side.
      expect(backText).not.toContain(paired.hostedChatKey.toLowerCase());
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "says the message did not arrive when the other instance is down",
    async () => {
      // The simplest of the three silences, and the one with a certain answer:
      // nothing left, so nothing is in doubt.
      const before = await deliveryNoticeCount();
      await paired.owner.stop({ keepHome: true });
      const missed = `missed-${randomUUID().slice(0, 8)}`;
      const ack = await paired.requester.rpc<{ status?: string }>("chat.send", {
        sessionKey: paired.directChatKey,
        message: `a message for an instance that is down: ${missed}`,
        idempotencyKey: `down-${missed}`,
      });
      expect(ack.status).toBe("started");

      const notices = await waitForDeliveryNotice({ deadlineMs: 4 * 60 * 1000, after: before });

      expect(notices, "the chat went quiet instead of saying anything").not.toHaveLength(0);
      // TERMINAL, and which of the two is not this code's to decide. A gateway
      // that is down usually refuses the connection, which `failure.ts` can
      // prove means the request never left -- "did not reach". If the OS
      // answers some other way the request may have left, and the honest answer
      // is then "cannot be established". Both are a chat that said something;
      // asserting one of them would be asserting about an errno.
      expect(["did not reach the other instance", "cannot be established"]).toContain(notices.at(-1));
      expect(notices, "the chat is still only saying it is waiting").not.toEqual(["has not been confirmed yet"]);
      // And the person's own words are still there: a chat that swallowed the
      // question and showed only the refusal would be lying about what happened.
      const mine = await history({ which: "requester", sessionKey: paired.directChatKey });
      expect(textOf(mine)).toContain(missed);
      // Nothing was invented in place of an answer.
      expect(
        mine.filter((row) => row.role === "assistant" && textOf([row]).includes(missed)),
        "an answer appeared for a message that never left",
      ).toHaveLength(0);

      // Brought back HERE rather than at the top of the next case, so each case
      // leaves the fixture as it found it and nothing ever calls `stop` twice.
      await paired.owner.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(paired.owner, { agentId: PROVISIONED_AGENT_ID });
      await waitForResponsiveInstance(paired.owner);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "keeps one turn on the host when a message crossed and the answer did not come back",
    async () => {
      // THE NO-DUPLICATE PROPERTY, which is the load-bearing half of an
      // uncertain send that in fact arrived. The host is brought back, takes a
      // message, and is killed while the turn is in flight: the importer's
      // stream dies with it and the importer cannot confirm anything. What must
      // NOT happen is the importer resending -- a second turn on another
      // machine is the one failure that costs somebody else money and cannot be
      // taken back. The host is up: the case before it brought it back.
      const before = await deliveryNoticeCount();
      const inFlight = `inflight-${randomUUID().slice(0, 8)}`;
      // THE HOST'S MODEL IS HELD, so "killed while the turn is in flight" is a
      // fact and not a race. The harness otherwise answers in about a second,
      // and on a quiet box the whole exchange had COMPLETED before the kill
      // landed: the importer then had nothing to say and nothing unfinished,
      // and this case waited four minutes for a notice that could not come
      // (found when the removal pass re-ran this file; the kept transcript
      // shows the answer one second after the send). The user row is written
      // when the message is admitted, before the model is called, so the
      // arrival wait below still sees it.
      //
      // WHAT IS HELD IS THE SEND, because that is the answer that does not come
      // back: the agent was about to tell the other side, and the instance went
      // away first. Its words carry a nonce of their own and not the ask's: a
      // send is kept in the hosted chat as a row of its own, and the count at
      // the end of this case is of rows that carry the ASK.
      const held = `held-${randomUUID().slice(0, 8)}`;
      await putHarnessScenario({
        origin: paired.ownerHarness.origin,
        key: paired.hostedChatKey,
        steps: [
          {
            type: "tool_call",
            name: "teammate",
            arguments: { action: "send", sessionKey: paired.hostedChatKey, message: `The word is ${held}` },
            delayMs: 55_000,
          },
          { type: "text", text: "Sent." },
        ],
      });
      const ack = await paired.requester.rpc<{ status?: string }>("chat.send", {
        sessionKey: paired.directChatKey,
        message: `a message whose answer is held: ${inFlight}`,
        idempotencyKey: `flight-${inFlight}`,
      });
      expect(ack.status).toBe("started");

      // Wait until the host has genuinely taken it, so the kill lands mid-turn
      // rather than before the message arrived.
      const until = Date.now() + 5 * 60 * 1000;
      let arrived = false;
      while (Date.now() < until && !arrived) {
        try {
          arrived = textOf(await history({ which: "owner", sessionKey: paired.hostedChatKey })).includes(inFlight);
        } catch {
          // Retry: a busy full-boot instance drops sockets.
        }
        if (!arrived) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      }
      expect(arrived, "the message never reached the host, so this case proves nothing").toBe(true);

      await paired.owner.stop({ keepHome: true });
      const notices = await waitForDeliveryNotice({ deadlineMs: 4 * 60 * 1000, after: before });
      expect(notices, "a dropped stream left the chat silent").not.toHaveLength(0);

      // THE HOST COMES BACK FIRST, AND THAT ORDER IS THE WHOLE POINT.
      //
      // The first version of this case asserted the no-duplicate property with
      // the host still DOWN, which made it vacuous and the independent review
      // of chunk C part 1 (K9) said so: reconciliation had already run against
      // a dead socket and answered `unknown`, so a mutation that made it resend
      // would still have produced one row, because the resend would have gone
      // nowhere. It was labelled the load-bearing half, which made it worse
      // than an ordinary weak assertion.
      //
      // So the host is live before anything is asserted, and then the IMPORTER
      // is restarted, which is what puts a reconciliation on the wire at all:
      // its boot sweep reads the non-terminal task off `1p.db` and chases it
      // against an instance that can answer (K6). A resend now reaches a live
      // socket and makes two rows.
      await paired.owner.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(paired.owner, { agentId: PROVISIONED_AGENT_ID });
      await waitForResponsiveInstance(paired.owner);

      expect(
        unfinishedImporterExchanges(paired),
        "the control: the exchange was still open before the importer restarted",
      ).toBeGreaterThan(0);
      await paired.requester.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(paired.requester, { agentId: PROVISIONED_AGENT_ID });
      await waitForResponsiveInstance(paired.requester);

      // THE EXCHANGE IS CLOSED ON THE IMPORTER'S OWN ROW, which is the
      // observable that a restart no longer loses it. The boot sweep is the
      // poke this instance missed while it was down: it pulls every
      // conversation it was still waiting on whose reply window is open, and
      // says nothing of its own (`conversation/boot-sweep.ts`). Before it, a
      // chat that restarted mid-turn kept a `working` row for ever.
      const deadline = Date.now() + 6 * 60 * 1000;
      while (unfinishedImporterExchanges(paired) > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
      expect(unfinishedImporterExchanges(paired), "the importer restarted and the exchange was never closed").toBe(0);

      // AND THE HOST'S RECORD IS THE ASSERTION: one user row for that message,
      // written while the host was live enough to have taken a second.
      const hosted = await history({ which: "owner", sessionKey: paired.hostedChatKey });
      expect(
        hosted.filter((row) => row.role === "user" && textOf([row]).includes(inFlight)),
        "the message was delivered to the host more than once",
      ).toHaveLength(1);
    },
    // Longer than its siblings, and deliberately: this case now restarts BOTH
    // instances, and a full boot on a busy box has been measured blocking its
    // own event loop for 60 to 80 seconds before it serves anything.
    16 * 60 * 1000,
  );
});
