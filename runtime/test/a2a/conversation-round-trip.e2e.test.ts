/**
 * Two real instances, one real message, one real answer.
 *
 * Author: lane `{02p}` (section 02 chunk B, the flip and the paired proof). The
 * two-instance harness is `{07}`'s, the pairing helper is `{02n}`'s and the
 * model harness is the repository's own; none of them is edited here.
 *
 * THIS IS THE FILE THE FLIP RESTS ON. Everything in section 02 was tested in
 * pieces -- the mapping, the ingress, the transport, the route, the projection
 * -- and every piece can be green while the two instances disagree about the
 * one thing that matters: whether a person can type into a chat with somebody
 * else's agent and get an answer. Until this passed, `no_transport` was the
 * truthful answer and the roster said so.
 *
 * NOTHING IS ASSERTED FROM WORDING. Every string asserted is a nonce this test
 * minted. The ASK carries one, which the host's provider captures must hold, so
 * the message genuinely crossed and genuinely reached a model on the OTHER
 * instance. The ANSWER is a second one, and it is scripted as what the agent
 * really does since a shared chat became a team chat (operator, 2026-09-21): a
 * `teammate` send to the hosted chat's own key, then a closing line of prose
 * carrying a THIRD nonce. The second must reach the importer once, as the
 * agent's reply; the third must be in the host's chat and nowhere on the
 * importer. Neither echoes the input, so neither can pass by reflection.
 *
 * AND THE OWNER CAN TALK TO THEIR OWN AGENT IN THAT CHAT. The third case writes
 * into the hosted chat the way the page does, gets a prose answer, and finds
 * neither side of that exchange on the importer; then the importer writes again
 * and is answered, so the conversation survived it.
 *
 * WHERE THE PRIVACY CLAIM IS ASSERTED, and why not on a proxy. Terminating the
 * connection at a third address is exactly what this protocol is built to
 * notice, and it does: pairing through an interposed recording proxy fails at
 * `a2a.pair.approve` with `invalid_code`, measured with the control run both
 * ways. Nothing here weakens anything to get around that. The evidence is taken
 * on the RECEIVING instance instead, which is where "what the peer actually
 * received" genuinely lives: the hosted chat's own transcript, which is built
 * from the message that arrived, and the host's provider captures, which are
 * what its model was handed. Anything private that had crossed would be in one
 * of those two.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";
import { DEFAULT_PROJECT_ID } from "../../src/projects/types.js";
import { readHarnessRequests, waitForAssistantText } from "./harness-provider.js";
import {
  hostedChatKeys,
  scriptHostProse,
  scriptHostReply,
  startPairedConversation,
  type PairedConversation,
} from "./paired-conversation.js";

/** Two full boots, two skills-sync blocks, a pairing, the opening and three scripted exchanges, and the owner's turn. */
const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

/**
 * Every task state the hosting instance has recorded, read straight off its file.
 *
 * Read-only and raw, the way `conversation-mapping.e2e.test.ts` reads a schema
 * version: opening the shared handle would migrate the file this test process
 * is only meant to observe, and the question is what the RUNNING instance put
 * there. WAL lets a reader in while the gateway holds it.
 */
function hostedTaskStates(): string[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(paired.owner.stateDir, "easy.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT state FROM a2a_tasks").all() as Array<{ state?: unknown }>)
      .map((row) => (typeof row.state === "string" ? row.state : ""))
      .filter(Boolean);
  } finally {
    db.close();
  }
}

/** Every send this file scripted, so the last case can say that NOTHING ELSE came back. */
const scriptedSends: string[] = [];

/** Every nonce that must never be found on the importer. */
const hostOnly: string[] = [];

const nonce = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

/**
 * One exchange the way a person has it: the importer asks, the host's agent
 * SENDS its answer and then says something to its own operator.
 */
async function askAndGetTheSend(label: string): Promise<{ ask: string; sent: string; closing: string }> {
  const ask = nonce(`${label}-ask`);
  const sent = `The word is ${nonce(`${label}-sent`)}`;
  const closing = nonce(`${label}-host-only`);
  scriptedSends.push(sent);
  hostOnly.push(closing);
  await scriptHostReply(paired, { text: sent, closing: `I have told them. ${closing}` });
  const answer = await waitForAssistantText({
    instance: paired.requester,
    sessionKey: paired.directChatKey,
    message: `please look this up: ${ask}`,
    idempotencyKey: `ask-${ask}`,
    contains: sent,
    deadlineMs: 8 * 60 * 1000,
    describeFailure: async () => {
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" }).catch(() => []);
      return `owner harness saw ${captures.length} provider requests`;
    },
  });
  expect(answer).toContain(sent);
  return { ask, sent, closing };
}

/** Everything the fixture can read of the importer: its chat, and what its own models were handed. */
async function everythingOnTheImporter(): Promise<string> {
  const history = await paired.requester.rpc<{ messages?: unknown[] }>("chat.history", {
    sessionKey: paired.directChatKey,
    limit: 200,
  });
  const captures = await readHarnessRequests({ origin: paired.requesterHarness.origin, key: "all" }).catch(() => []);
  return `${JSON.stringify(history.messages ?? [])}\n${JSON.stringify(captures.map((capture) => capture.body ?? {}))}`;
}

async function hostedChatText(): Promise<string> {
  const history = await paired.owner.rpc<{ messages?: unknown[] }>("chat.history", {
    sessionKey: paired.hostedChatKey,
    limit: 200,
  });
  return JSON.stringify(history.messages ?? []);
}

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS });
}, SUITE_TIMEOUT_MS);

// A failing scenario keeps both temp homes so the cause can be read out of the
// receiving instance's gateway log. Nothing else says WHY a message was
// refused: the delivery queue records only that it gave up.
let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  await paired?.stop({ keepHome: anyCaseFailed });
});

describe("a person on one instance talks to an agent on another", () => {
  it(
    "gets the agent's answer back into the chat it was asked from, and wakes the host once",
    async () => {
      // The flip's claim, asserted on the roster rather than on a constant.
      const roster = await paired.requester.rpc<{
        imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }>;
      }>("a2a.imported.list", {});
      const row = roster.imported.find((entry) => entry.localAgentId === paired.paired.importedAgentId);
      expect(row?.dispatchable, JSON.stringify(row)).toBe(true);
      expect(row?.reason).toBeUndefined();

      // The hosting side opened a chat of its own for this conversation, which
      // is what the setup's opening message proved and this names.
      expect(paired.hostedChatKey).toContain(":a2a:");

      const { ask: sentinel, sent, closing } = await askAndGetTheSend("round-trip");

      // THE REPLY WAS PROJECTED AND NOT REFLECTED. If the remote agent's answer
      // were submitted back as a prompt, the importer would send it out again:
      // a second user row here and a second message in the hosted chat there.
      // Counted on rows rather than on provider requests, because the hosting
      // instance makes model calls of its own -- auto-titling among them -- and
      // a count of those would fail for a reason that has nothing to do with
      // reflection.
      const mine = await paired.requester.rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
        sessionKey: paired.directChatKey,
        limit: 100,
      });
      const rowsWith = (messages: Array<{ role?: string }> | undefined, role: string, word = sentinel) =>
        (messages ?? []).filter((row) => row.role === role && JSON.stringify(row).includes(word)).length;
      expect(rowsWith(mine.messages, "user"), "the reply came back as a new prompt").toBe(1);
      // (1) THE SEND IS THE AGENT'S REPLY OVER HERE: one assistant row, once.
      expect(
        rowsWith(mine.messages, "assistant", sent),
        "the send did not land exactly once as the agent's reply",
      ).toBe(1);

      const theirs = await paired.owner.rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
        sessionKey: paired.hostedChatKey,
        limit: 100,
      });
      expect(rowsWith(theirs.messages, "user"), "the hosting side was asked twice").toBe(1);

      // (2) THE AGENT'S PROSE STAYED WITH ITS OPERATOR. The control first: the
      // closing line is in the host's own chat, so its absence over there is
      // about words that exist.
      expect(rowsWith(theirs.messages, "assistant", closing), "the host's closing prose is not in its own chat").toBe(
        1,
      );
      expect(await everythingOnTheImporter(), "the host's prose reached the importer").not.toContain(closing);

      // And a model on the OTHER instance really served it, which the transcript
      // cannot say: a turn that died before reaching a provider settles much
      // like one that ran.
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" });
      expect(captures.some((capture) => JSON.stringify(capture.body ?? {}).includes(sentinel))).toBe(true);

      // THE HOSTING SIDE KNOWS WHOSE WORDS THESE ARE. A peer's message reaching
      // the model as the local operator's is the impersonation `docs/access.md`
      // forbids, and the runtime's defence is a marker in the copy the provider
      // is handed. Asserted on the CAPTURE rather than on the transcript,
      // because the capture is what the model actually read.
      const served = JSON.stringify(captures.map((capture) => capture.body));
      expect(served, "the host's model was not told the sender is on another instance").toContain("[remote ");

      // And the hosted chat records the same fact durably, as the fourth
      // provenance kind rather than as a human at a surface on this instance.
      const hostedUserRow = (theirs.messages ?? []).find(
        (row) => row.role === "user" && JSON.stringify(row).includes(sentinel),
      );
      expect(JSON.stringify(hostedUserRow ?? null)).toContain("remote_peer");
      expect(JSON.stringify(hostedUserRow ?? null)).not.toContain("external_user");

      // THE TASK COMPLETED, AND ONLY BECAUSE THE TURN SETTLED. `completed` is
      // written by the reply stream's terminal frame, which it yields on
      // `turn_settled` and never on its deadline -- a stream that gave up ends
      // with nothing terminal, so a `completed` row cannot come from running out
      // of patience. Nothing is `failed`.
      const states = hostedTaskStates();
      expect(states, "the hosting instance recorded no task at all").not.toHaveLength(0);
      expect(states).toContain("completed");
      expect(states).not.toContain("failed");
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "keeps a follow-up in the same two chats",
    async () => {
      const { ask: followUp, sent } = await askAndGetTheSend("follow-up");

      // Same chat on the hosting side: a second conversation would have derived
      // a second key, which is the failure `docs/conversations.md` forbids by
      // name -- separate chats with one remote agent must not merge, and a
      // follow-up must not open a new one.
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);

      // And the importer's chat holds both exchanges.
      const history = await paired.requester.rpc<{ messages?: unknown[] }>("chat.history", {
        sessionKey: paired.directChatKey,
        limit: 100,
      });
      expect(JSON.stringify(history.messages ?? [])).toContain(followUp);
      expect(JSON.stringify(history.messages ?? [])).toContain(sent);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "puts each chat in its own instance's sidebar, counted and previewed",
    async () => {
      // THE OPERATOR'S REPORT (2026-09-23): the importer's chat held both sides
      // of every exchange and its catalogue row said `messageCount 0` with no
      // preview and no title, so the sidebar, which lists nothing below one
      // message, never showed it. No local run writes that chat's rows, which
      // is how they missed the hook a local chat is counted by. The hosted chat
      // IS written by a local run, and is asserted beside it so that both halves
      // of one conversation are shown to be listed, not only the one that broke.
      type IndexRow = {
        messageCount?: number;
        lastText?: string | null;
        lastTextAt?: string | null;
        title?: string | null;
      };
      const sides = [
        { side: "importer", instance: paired.requester, sessionKey: paired.directChatKey },
        { side: "host", instance: paired.owner, sessionKey: paired.hostedChatKey },
      ];
      for (const { side, instance, sessionKey } of sides) {
        const { session } = await instance.rpc<{ session?: IndexRow | null }>("session_index.get", { sessionKey });
        const described = `${side}: ${JSON.stringify(session)}`;
        // Two exchanges at least, each a question and an answer.
        expect(session?.messageCount ?? 0, described).toBeGreaterThanOrEqual(4);
        expect(session?.lastText, described).toBeTruthy();
        expect(session?.lastTextAt, described).toBeTruthy();
        const listed = await instance.rpc<{ sessions?: Array<{ sessionKey?: string }> }>("sidebar.chats.list", {
          projectId: DEFAULT_PROJECT_ID,
          folder: null,
          allProjects: true,
        });
        expect(
          (listed.sessions ?? []).map((row) => row.sessionKey),
          `${side}: the chat is not in the sidebar`,
        ).toContain(sessionKey);
      }
      // The importer's chat is named from the operator's first words, as a
      // local chat is; it stayed nameless while it went uncounted.
      const { session: direct } = await paired.requester.rpc<{ session?: IndexRow | null }>("session_index.get", {
        sessionKey: paired.directChatKey,
      });
      expect(direct?.title, JSON.stringify(direct)).toBeTruthy();
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "lets the owner talk to their own agent in that chat, and none of it reaches the other instance",
    async () => {
      // (3) THE OWNER, THE WAY THE PAGE DOES IT: `chat.appendMessage` with
      // `startTurn`, which is the owner's door. The agent answers in PROSE,
      // which is how it answers its operator.
      const ownerSecret = nonce("owner-secret");
      const agentSecret = nonce("agent-secret");
      hostOnly.push(ownerSecret, agentSecret);
      await scriptHostProse(paired, { text: `Between us: ${agentSecret}` });
      const accepted = await paired.owner.rpc<{ ok?: boolean; deliveryId?: string }>("chat.appendMessage", {
        sessionKey: paired.hostedChatKey,
        role: "user",
        message: `privately, what do you make of them? ${ownerSecret}`,
        idempotencyKey: `owner-${ownerSecret}`,
        startTurn: true,
      });
      expect(accepted.ok, JSON.stringify(accepted)).toBe(true);

      // THE CONTROL: both halves really happened in the host's chat.
      const until = Date.now() + 8 * 60 * 1000;
      let hosted = "";
      while (Date.now() < until) {
        hosted = await hostedChatText().catch(() => "");
        if (hosted.includes(agentSecret)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      expect(hosted, "the owner's message is not in the hosted chat").toContain(ownerSecret);
      expect(hosted, "the agent never answered its owner").toContain(agentSecret);

      const before = await everythingOnTheImporter();
      expect(before).not.toContain(ownerSecret);
      expect(before).not.toContain(agentSecret);

      // AND THE CONVERSATION STILL WORKS. The importer's next exchange walks
      // the hosted chat from a mark taken AFTER the owner's turn, and a pull
      // walks a tail that holds it, so this is also where a leak would show.
      await askAndGetTheSend("after-the-owner");
      const after = await everythingOnTheImporter();
      expect(after).not.toContain(ownerSecret);
      expect(after).not.toContain(agentSecret);
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
    },
    // The owner's turn and then a whole exchange, each with its own deadline.
    2 * CASE_TIMEOUT_MS,
  );

  it(
    "lets nothing private reach the other instance",
    async () => {
      // WHAT CROSSED, AND ONLY WHAT CROSSED. Each direction is taken from the
      // side that RECEIVED it, which is where "what the peer actually sent"
      // lives: the hosting instance's record of the peer-authored rows, and the
      // importer's record of the rows the host's agent sent back.
      //
      // NOT the whole hosted chat and NOT the host's provider captures, which
      // was the first instrument and was measuring the wrong thing: both are
      // full of the RECEIVER's own private material by construction -- its
      // agent's replies, its thinking level, its system prompt -- so a forbidden
      // word in either says nothing about what travelled. It failed on
      // "thinking" for exactly that reason, from the receiver's own records.
      // The proxy that would show the literal bytes cannot be used: terminating
      // the connection at a third address makes the spoken codes disagree, which
      // is the key binding working, and nothing here is weakened for it.
      type HistoryRow = {
        role?: string;
        provenance?: { kind?: string };
        /** A row carries either parts or a bare string, depending on its writer. */
        content?: string | Array<{ type?: string; text?: string }>;
      };
      /**
       * The TEXT a row carries, which is what a message part is on the wire.
       *
       * Serialising the whole row drags in the receiver's own bookkeeping --
       * provenance, ids, display flags -- and this case then fails on its own
       * records rather than on anything that travelled. A system entry that
       * really had crossed would still be caught, because it would arrive as a
       * text part carrying its `[system]` prefix.
       */
      const textOf = (rows: HistoryRow[]): string =>
        rows
          .flatMap((row) => {
            const content = row.content;
            if (typeof content === "string") {
              return [content];
            }
            return Array.isArray(content) ? content.map((part) => part?.text ?? "") : [];
          })
          .join("\n");
      const arrived = await paired.owner.rpc<{ messages?: HistoryRow[] }>("chat.history", {
        sessionKey: paired.hostedChatKey,
        limit: 100,
      });
      const cameBack = await paired.requester.rpc<{ messages?: HistoryRow[] }>("chat.history", {
        sessionKey: paired.directChatKey,
        limit: 100,
      });
      // The PEER-AUTHORED rows, not every user row. A typed system entry is
      // stored as a `user` row with an `internal_system` provenance and a
      // literal `[system]` prefix (`runtime/AGENTS.md`), so a filter on the role
      // alone sweeps the receiver's own internal records into "what the peer
      // sent" and fails on its own prefix. The fourth provenance kind is what
      // says a peer wrote it, and the control below fails loudly if this filter
      // ever matches nothing.
      const inbound = (arrived.messages ?? []).filter(
        (row) => row.role === "user" && row.provenance?.kind === "remote_peer",
      );
      // Every assistant row in this chat is a projected reply: the chat's agent
      // runs on the other instance and no local turn can write here.
      const outbound = (cameBack.messages ?? []).filter((row) => row.role === "assistant");
      const inboundText = textOf(inbound);
      const outboundText = textOf(outbound);
      const wire = `${inboundText}\n${outboundText}`;

      // The control first, in BOTH directions: the operator's words reached the
      // host and the host's answer reached the importer, so the absences below
      // are about a populated record and not an empty one.
      expect(inbound.length, "nothing arrived on the hosting side").toBeGreaterThan(0);
      expect(outbound.length, "nothing came back to the importer").toBeGreaterThan(0);
      expect(wire).toContain("please look this up");

      // And none of this crossed TO the peer. Asserted on the inbound direction,
      // which is the one this instrument can settle.
      //
      // THE REPLY DIRECTION IS ASSERTED TOO, WHICH AN ECHO NEVER ALLOWED. The
      // host used to answer by echoing its model's input, its own `[system]`
      // entries included, so a forbidden word in a reply said nothing about what
      // the projection let through. Every reply here is a scripted send, so what
      // came back must be EXACTLY what was sent and nothing else: not the
      // opening message's unscripted prose, not a closing line, not the agent's
      // answer to its owner.
      const cameBackTexts = outbound.map((row) => textOf([row]).trim()).filter(Boolean);
      expect(cameBackTexts.toSorted()).toEqual(scriptedSends.toSorted());
      for (const word of hostOnly) {
        expect(outboundText, `"${word}" reached the importer`).not.toContain(word);
      }
      for (const forbidden of [
        "thinking",
        "reasoning",
        "tool_call",
        "toolcall",
        "tool_result",
        "toolresult",
        "openclawsystem",
        "team-chat-guidance",
        "[system]",
        "internal_system",
      ]) {
        expect(inboundText.toLowerCase(), `"${forbidden}" reached the peer's agent`).not.toContain(forbidden);
      }

      // The IMPORTER's own chat key is a local identifier and never the host's
      // business: `docs/conversations.md` keeps session keys private to their
      // instance. The hosted key is the host's own and is expected in its own
      // records, so asserting on it here would be asserting nothing.
      expect(wire).not.toContain(paired.directChatKey);
      expect(wire).not.toContain(paired.paired.importedAgentId);
      // And the text really was read, rather than an empty join passing every
      // absence above: both directions carried words.
      expect(textOf(inbound).length).toBeGreaterThan(0);
      expect(textOf(outbound).length).toBeGreaterThan(0);
    },
    CASE_TIMEOUT_MS,
  );
});
