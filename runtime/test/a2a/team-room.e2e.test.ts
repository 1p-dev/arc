/**
 * A team room between THREE real instances: one host, and two DIFFERENT
 * installations that imported its agent, both in the one hosted chat.
 *
 * `chat-join.e2e.test.ts` joins a room from a second chat of the SAME importer,
 * which proves every hop of a join without a third boot. What it cannot prove
 * is the room's reason to exist: two other sides that are not the same
 * installation, each hearing only what the host's agent addressed to it. So
 * this boots a third instance and pairs it with the host the way a person does,
 * joins it into the room by invite, and then:
 *
 *   - both importers write into the room;
 *   - the host's agent (scripted through the harness provider) sends `to` each
 *     by the handle the room shows, and each importer receives only its own;
 *   - a send that names nobody is refused, and the refusal lists both handles;
 *   - the host's chat list row says `team`, with two participants.
 *
 * Three full boots, so it is the most expensive file in this directory; run it
 * alone (`HEAVY_E2E=1`, one worker, no file parallelism).
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CHAT_JOINER_TEST_MODE_ENV, joinChat, makeChatInvite } from "./chat-invite-shares.js";
import {
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForAssistantText,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import {
  hostedChatKeys,
  hostedChatText,
  startPairedConversation,
  unfinishedImporterExchanges,
  type PairedConversation,
} from "./paired-conversation.js";
import { pairInstances, PROVISIONED_AGENT_ID, stopPeople, type PairedAgents } from "./pairing-steps.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const SUITE_TIMEOUT_MS = 40 * 60 * 1000;
const CASE_TIMEOUT_MS = 20 * 60 * 1000;

/** The first importer is the fixture's requester; the second is booted here. */
let paired: PairedConversation;
let second: PlayerOneInstance | undefined;
let secondPairing: PairedAgents;

async function eventually(label: string, check: () => Promise<boolean>, deadlineMs = 4 * 60 * 1000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (await check().catch(() => false)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`team room step "${label}" did not happen within ${deadlineMs}ms`);
}

async function chatText(instance: PlayerOneInstance, sessionKey: string): Promise<string> {
  const history = await instance.rpc<{ messages?: unknown[] }>("chat.history", { sessionKey, limit: 200 });
  return JSON.stringify(history.messages ?? []);
}

type Participant = { peerId: string; contact?: { handle?: string } };

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS, names: ["team-host", "team-a"] });
  const harness = await reserveHarnessProvider();
  const booted = await startPlayerOneInstance({
    name: "team-b",
    boot: "full",
    startTimeoutMs: SUITE_TIMEOUT_MS,
    env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl, ...CHAT_JOINER_TEST_MODE_ENV, ...harness.env }),
  });
  second = booted;
  await waitForProvisionedAgent(booted, { agentId: PROVISIONED_AGENT_ID });
  await waitForResponsiveInstance(booted);
  // The same share link the first importer used: publishing the same agent
  // again answers the same publication, which is what a join is checked against.
  secondPairing = await pairInstances({
    owner: paired.owner,
    requester: booted,
    agentId: PROVISIONED_AGENT_ID,
    displayName: "Owner general",
  });
  if (secondPairing.publicationId !== paired.paired.publicationId) {
    throw new Error("team room setup: the second importer paired to another publication");
  }
}, SUITE_TIMEOUT_MS);

let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  if (second) {
    if (anyCaseFailed) {
      console.error(`team room second importer kept for diagnosis; gateway log: ${second.logPath}`);
    }
    await stopPeople(second);
    await second.stop({ keepHome: anyCaseFailed }).catch(() => {});
  }
  await paired?.stop({ keepHome: anyCaseFailed });
}, SUITE_TIMEOUT_MS);

describe("a team room with two other installations in it", () => {
  it(
    "addresses each by handle, delivers only to the one addressed, refuses a send to nobody, and is marked team",
    async () => {
      const b = second;
      if (!b) {
        throw new Error("the second importer did not start");
      }
      const room = paired.hostedChatKey;

      // ---- B JOINS THE ROOM THE FIRST IMPORTER OPENED -------------------------
      const made = await makeChatInvite(paired.owner, { sessionKey: room });
      const joined = await joinChat(b, made.link);
      await eventually("joined line", async () => (await hostedChatText(paired)).includes(" joined"));
      expect(await hostedChatKeys(paired.owner)).toEqual([room]);

      // ---- THE ROOM'S MARKER: derived, on the host's list row ----------------
      await eventually("team marker", async () => {
        const row = await paired.owner.rpc<{ session?: { room?: string | null; participantCount?: number } }>(
          "session_index.get",
          { sessionKey: room },
        );
        return row.session?.room === "team" && row.session.participantCount === 2;
      });

      // ---- WHO IS WHO: each participant's handle, by the connection it is on --
      const grants = await paired.owner.rpc<{ grants?: Array<{ grantId: string; granteePeerId: string }> }>(
        "a2a.peer.list",
      );
      const peerOf = (grantId: string): string => {
        const peerId = grants.grants?.find((grant) => grant.grantId === grantId)?.granteePeerId;
        if (!peerId) {
          throw new Error(`team room: no grant ${grantId} on the host`);
        }
        return peerId;
      };
      const { participants } = await paired.owner.rpc<{ participants: Participant[] }>("session.participants.get", {
        sessionKey: room,
      });
      const handleOf = (peerId: string): string => {
        const handle = participants.find((participant) => participant.peerId === peerId)?.contact?.handle;
        if (!handle) {
          throw new Error(`team room: no handle for ${peerId} in ${JSON.stringify(participants)}`);
        }
        return handle;
      };
      const handleA = handleOf(peerOf(paired.paired.grantId));
      const handleB = handleOf(peerOf(secondPairing.grantId));
      expect(handleA).toMatch(/^c-[0-9a-z]{4,6}$/);
      expect(handleB).toMatch(/^c-[0-9a-z]{4,6}$/);
      expect(handleA).not.toBe(handleB);

      const nonce = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;
      const scriptSend = async (params: { to?: string; text: string; closing: string }) =>
        await putHarnessScenario({
          origin: paired.ownerHarness.origin,
          key: room,
          steps: [
            {
              type: "tool_call",
              name: "teammate",
              arguments: { action: "send", ...(params.to ? { to: params.to } : {}), message: params.text },
            },
            { type: "text", text: params.closing },
          ],
        });

      // ---- A WRITES; THE HOST ANSWERS A, BY HANDLE ----------------------------
      const forA = `For A only: ${nonce("for-a")}`;
      const closingA = nonce("closing-a");
      await scriptSend({ to: handleA, text: forA, closing: `Told A. ${closingA}` });
      await waitForAssistantText({
        instance: paired.requester,
        sessionKey: paired.directChatKey,
        message: `from A ${nonce("ask-a")}`,
        idempotencyKey: nonce("idem-a"),
        contains: forA,
        deadlineMs: 8 * 60 * 1000,
      });
      await eventually("host's closing prose for A", async () => (await hostedChatText(paired)).includes(closingA));

      // ---- B WRITES; THE HOST ANSWERS B, BY HANDLE ----------------------------
      const forB = `For B only: ${nonce("for-b")}`;
      const closingB = nonce("closing-b");
      await scriptSend({ to: handleB, text: forB, closing: `Told B. ${closingB}` });
      const askB = nonce("ask-b");
      await waitForAssistantText({
        instance: b,
        sessionKey: joined.sessionKey,
        message: `from B ${askB}`,
        idempotencyKey: nonce("idem-b"),
        contains: forB,
        deadlineMs: 8 * 60 * 1000,
      });
      await eventually("host's closing prose for B", async () => (await hostedChatText(paired)).includes(closingB));
      // B's words landed in the ROOM, beside A's.
      expect(await hostedChatText(paired)).toContain(askB);

      // ---- A SEND THAT NAMES NOBODY IS REFUSED, LISTING BOTH ------------------
      const toNobody = `For whoever: ${nonce("to-nobody")}`;
      const closingNobody = nonce("closing-nobody");
      await scriptSend({ text: toNobody, closing: `Could not send. ${closingNobody}` });
      const askAgain = nonce("ask-again");
      const ack = await paired.requester.rpc<{ status?: string }>("chat.send", {
        sessionKey: paired.directChatKey,
        message: `from A again ${askAgain}`,
        idempotencyKey: nonce("idem-again"),
      });
      expect(ack.status).toBe("started");
      await eventually("host's closing prose after the refusal", async () =>
        (await hostedChatText(paired)).includes(closingNobody),
      );
      // The refusal is the tool result the host's model read next: it names the
      // choice and both handles.
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: room });
      // The refusal's own words, not "more than one other side" alone, which the
      // prompt's own guidance can say too.
      const refusal = captures
        .map((capture) => JSON.stringify(capture.body ?? {}))
        .find((body) => body.includes("This chat has more than one other side, so name who with to:"));
      expect(refusal, "the host's model was told the send needs a recipient").toBeDefined();
      expect(refusal).toContain(handleA);
      expect(refusal).toContain(handleB);

      // ---- EACH IMPORTER HOLDS ONLY ITS OWN -----------------------------------
      // Asked after everything above has come to rest, so an absence is about
      // words that exist and exchanges that are over.
      await eventually(
        "both importers' exchanges at rest",
        async () => unfinishedImporterExchanges(paired) === 0 && unfinishedImporterExchanges({ requester: b }) === 0,
      );
      const aSees = await chatText(paired.requester, paired.directChatKey);
      const bSees = await chatText(b, joined.sessionKey);
      expect(aSees).toContain(forA);
      expect(aSees).not.toContain(forB);
      expect(bSees).toContain(forB);
      expect(bSees).not.toContain(forA);
      for (const [side, seen] of [
        ["A", aSees],
        ["B", bSees],
      ] as const) {
        expect(seen, `${side} received the send that named nobody`).not.toContain(toNobody);
        // The host's prose to its own operator stays on the host.
        expect(seen, `${side} received the host's prose`).not.toContain(closingA);
        expect(seen, `${side} received the host's prose`).not.toContain(closingB);
      }

      // ---- STILL ONE ROOM, STILL MARKED TEAM ----------------------------------
      expect(await hostedChatKeys(paired.owner)).toEqual([room]);
      const row = await paired.owner.rpc<{ session?: { room?: string | null; participantCount?: number } }>(
        "session_index.get",
        { sessionKey: room },
      );
      expect(row.session).toMatchObject({ room: "team", participantCount: 2 });
    },
    CASE_TIMEOUT_MS,
  );
});
