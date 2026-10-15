/**
 * Two instances pair when the ASKING side's agent drives it through its own
 * tool, `a2a_connections`, and a message then crosses the connection it made.
 *
 * Author: lane `{dfr-files}`. The fixture is `paired-conversation.ts` with its
 * pairing step swapped (`pair`), everything else unchanged; every other paired
 * file pairs through the Connections page's RPCs, as a person does.
 *
 * WHAT IS DRIVEN BY WHOM, as it is in the product. The owner's operator
 * publishes its agent (the page's RPC). On the asking side a real turn of the
 * operator's own agent, `main`, scripted through the harness provider, calls
 * `a2a_connections` with `action: "request"` and the pasted link; the tool's
 * own answer carries the code, which the test copies out as the asking side's
 * person would. The OWNER'S PERSON enters it (`a2a.pair.approve`, human only:
 * no agent on either side can take that step, which
 * `a2a-connections.pairing.test.ts` pins). A second agent turn calls `claim`,
 * and the tool says Connected and names the roster row. Then the conversation
 * is opened and one exchange crosses it, exactly as on a person's pairing.
 *
 * THE ASKING AGENT IS `main`, SEEDED AS A REAL INSTALL SEEDS IT. Every install
 * gets `main` with `default: true` from its seed (`ops/deploy/1p.json`), and
 * `main`'s tool group carries the management tools, `a2a_connections` among
 * them. A fresh test home has no seed, so its default fell to `coordinator`,
 * whose group has no management tools by design, and the tool answered "Tool
 * a2a_connections not found" (battery b28). The requester is therefore booted
 * with `main` in its config as the seed has it (`requesterConfig`).
 *
 * THE TOOL IS DEFERRED, AS IT IS FOR EVERY `main`. Only a kernel of tools is
 * offered on each turn; the rest of the group is loaded with `tools_load`. The
 * script calls `a2a_connections` directly, as a model told by the
 * `agent-sharing` skill would, and the runtime's progressive-disclosure guard
 * turns that into `tools_load({ tools: ["a2a_connections"], call })`, which
 * loads the tool and runs the call: the answer is the tool's own, recorded
 * under `tools_load` on the first turn and under `a2a_connections` once it is
 * loaded for the session.
 *
 * LOOPBACK, FOR THE AGENT, IN TEST MODE ONLY. Both instances are on
 * `http://127.0.0.1:<port>`. A person's pairing reaches loopback anywhere. The
 * agent tool's pairing calls reach it only in the two-instance test mode
 * (`agentPairingTransport` in `agents/tools/a2a-connections.ts`, lane
 * `{dfr-links}`, approved by the operator): the harness provider AND
 * `PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS`, which must be set on the REQUESTING
 * instance, the one whose agent makes the calls. The fixture sets both on both
 * instances, and setup fails by name at `request` if the tool is refused.
 *
 * Unit level, and not repeated here: every refusal of the tool, the code never
 * being enterable by an agent, the project a claim lands in
 * (`src/agents/tools/a2a-connections.pairing.test.ts`,
 * `a2a-connections.guard.test.ts`).
 *
 * THE COST. Two full boots, a pairing, one exchange.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { normalizeA2aPairingSecret } from "../../src/a2a/pairing-code.js";
import { TEST_MODE_ENV, defaultAgentId, until } from "./file-transfer-steps.js";
import { HARNESS_RESPONSES_MODEL, type HarnessProvider, putHarnessScenario } from "./harness-provider.js";
import {
  exchangeBySend,
  hostedChatText,
  startPairedConversation,
  type PairedConversation,
} from "./paired-conversation.js";
import {
  approvePairing,
  findOwnerPairingRequest,
  publishAgent,
  PROVISIONED_AGENT_ID,
  type PairedAgents,
} from "./pairing-steps.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

const SUITE_TIMEOUT_MS = 30 * 60 * 1000;

/** The operator's own agent, as every install's seed names it (`ops/deploy/1p.json`). */
const OPERATOR_AGENT_ID = "main";

type HistoryRow = { role?: string; toolName?: string; content?: string | Array<{ type?: string; text?: string }> };
type ImportedList = { imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }> };
type PeerList = { grants: Array<{ grantId: string; state: string; direction: string }> };

/** What the agent's pairing turns were told, kept for the assertions after setup. */
const told: { request?: string; claim?: string; sessionKey?: string } = {};

function textOf(row: HistoryRow): string {
  const content = row.content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
}

/**
 * Every answer `a2a_connections` gave in one chat, oldest first: its own rows,
 * and the load that ran it on the turn it was first called (see the header).
 */
async function toolAnswers(instance: PlayerOneInstance, sessionKey: string): Promise<string[]> {
  const reply = await instance.rpc<{ messages?: HistoryRow[] }>("chat.history", { sessionKey, limit: 200 });
  return (reply.messages ?? [])
    .filter((row) => row.role === "toolResult" && (row.toolName === "a2a_connections" || row.toolName === "tools_load"))
    .map(textOf);
}

/**
 * One agent turn on the asking side that makes ONE tool call and then ends,
 * and the answer the tool gave it. One scenario per turn: a tool call and the
 * request after its result are two steps.
 */
async function agentCalls(params: {
  requester: PlayerOneInstance;
  harness: HarnessProvider;
  sessionKey: string;
  args: Record<string, unknown>;
  message: string;
}): Promise<string> {
  const before = (await toolAnswers(params.requester, params.sessionKey)).length;
  const nonce = randomUUID().slice(0, 8);
  await putHarnessScenario({
    origin: params.harness.origin,
    key: params.sessionKey,
    steps: [
      { type: "tool_call", name: "a2a_connections", arguments: params.args },
      { type: "text", text: `done ${nonce}` },
    ],
  });
  const ack = await params.requester.rpc<{ status?: string }>("chat.send", {
    sessionKey: params.sessionKey,
    message: params.message,
    idempotencyKey: `agent-pairing-${nonce}`,
  });
  if (ack.status !== "started") {
    throw new Error(`agent pairing: the asking side would not take "${params.message}": ${JSON.stringify(ack)}`);
  }
  return await until({
    what: `agent pairing: the agent's ${String(params.args.action)} call was answered`,
    deadlineMs: 5 * 60 * 1000,
    read: async () => (await toolAnswers(params.requester, params.sessionKey))[before],
  });
}

/**
 * The pairing step, as the asking side's AGENT takes it. Throws with the step
 * named; the file's cases assert on what it kept.
 */
async function pairByTheAgentTool(ready: {
  owner: PlayerOneInstance;
  requester: PlayerOneInstance;
  requesterHarness: HarnessProvider;
}): Promise<PairedAgents> {
  const { owner, requester, requesterHarness } = ready;
  const published = await publishAgent({ owner, agentId: PROVISIONED_AGENT_ID, displayName: "Owner general" });

  // The operator's own agent on the asking side, in a chat of its own on the harness model.
  const asking = await defaultAgentId(requester);
  if (asking !== OPERATOR_AGENT_ID) {
    throw new Error(
      `agent pairing: the asking side's default agent is "${asking}", not the seeded "${OPERATOR_AGENT_ID}"`,
    );
  }
  const created = await requester.rpc<{ key: string }>("sessions.create", { agentId: asking });
  told.sessionKey = created.key;
  const patched = JSON.stringify(
    await requester.rpc<Record<string, unknown>>("sessions.patch", {
      key: created.key,
      model: HARNESS_RESPONSES_MODEL,
    }),
  );
  const [harnessProvider, harnessModel] = HARNESS_RESPONSES_MODEL.split("/");
  if (!harnessProvider || !harnessModel || !patched.includes(harnessProvider) || !patched.includes(harnessModel)) {
    throw new Error(`agent pairing: the asking agent's chat did not resolve ${HARNESS_RESPONSES_MODEL}: ${patched}`);
  }

  told.request = await agentCalls({
    requester,
    harness: requesterHarness,
    sessionKey: created.key,
    args: { action: "request", url: published.shareUrl, label: "their general" },
    message: `They sent me this link, please connect: ${published.shareUrl}`,
  });
  if (/Tool a2a_connections not found/.test(told.request)) {
    throw new Error(
      `agent pairing: the asking agent's turn has no a2a_connections tool: ${told.request.slice(0, 300)}`,
    );
  }
  if (told.request.includes("would not make that call")) {
    throw new Error(
      "agent pairing: the agent's pairing transport refused the owner's loopback address, although the " +
        "REQUESTING instance runs in the two-instance test mode, which opens loopback for the tool " +
        `(agentPairingTransport in agents/tools/a2a-connections.ts). The tool said: ${told.request.slice(0, 300)}`,
    );
  }
  const asked = /The code for (\S+) is:\n([^\n]+)\n/.exec(told.request);
  if (!asked) {
    throw new Error(`agent pairing: the request answer carried no code: ${told.request.slice(0, 300)}`);
  }
  const [, requestId, code] = asked;
  if (!normalizeA2aPairingSecret(code)) {
    throw new Error(`agent pairing: the request answer's code is not one the owner could enter: ${code}`);
  }

  // THE ONE STEP NO AGENT TAKES: the owner's person enters the code on their own instance.
  const ownerRequestId = await findOwnerPairingRequest({ owner, publicationId: published.publicationId });
  const grantId = await approvePairing({ owner, ownerRequestId, code });

  told.claim = await agentCalls({
    requester,
    harness: requesterHarness,
    sessionKey: created.key,
    args: { action: "claim", requestId },
    message: "They have entered the code.",
  });
  const connected = /is now in the roster as (\S+?)\.\s/.exec(told.claim);
  if (!told.claim.startsWith("Connected.") || !connected) {
    throw new Error(`agent pairing: the claim did not connect: ${told.claim.slice(0, 300)}`);
  }
  const importedAgentId = connected[1];
  const row = (await requester.rpc<ImportedList>("a2a.imported.list", {})).imported.find(
    (imported) => imported.localAgentId === importedAgentId,
  );
  if (!row) {
    throw new Error(`agent pairing: the claim named ${importedAgentId}, which the roster does not hold`);
  }
  return {
    ...published,
    requestId,
    ownerRequestId,
    grantId,
    importedAgentId,
    dispatchable: row.dispatchable,
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

describe("a pairing the asking side's agent makes with its own tool", () => {
  let paired: PairedConversation;
  let anyCaseFailed = false;

  beforeAll(async () => {
    paired = await startPairedConversation({
      timeoutMs: SUITE_TIMEOUT_MS,
      names: ["agent-pair-owner", "agent-pair-requester"],
      ownerEnv: TEST_MODE_ENV,
      requesterEnv: TEST_MODE_ENV,
      // The seed's `main`, with a workspace of its own under this home, as the seed gives it one.
      requesterConfig: ({ workspacesDir }) => ({
        agents: {
          list: [
            {
              id: OPERATOR_AGENT_ID,
              default: true,
              name: "Player One",
              workspace: path.join(workspacesDir, OPERATOR_AGENT_ID),
            },
          ],
        },
      }),
      pair: pairByTheAgentTool,
    });
  }, SUITE_TIMEOUT_MS);

  afterEach((ctx) => {
    if (ctx.task.result?.state === "fail") {
      anyCaseFailed = true;
    }
  });

  afterAll(async () => {
    await paired?.stop({ keepHome: anyCaseFailed });
  }, 300_000);

  it("completes through the tool: a code to hand on, the owner's person enters it, and the agent's claim connects", async () => {
    // The request answer is the tool's own: a code for the agent's person, never entered by the agent.
    expect(told.request).toMatch(/^Asked for access\. The code for \S+ is:\n/);
    expect(told.request).toContain("Entering it is the one step no agent takes");
    expect(told.claim).toMatch(/^Connected\. /);
    expect(told.claim).toContain(`is now in the roster as ${paired.paired.importedAgentId}.`);

    // Both sides agree: the owner's grant is live, and the asking side's roster holds the agent, reachable.
    const grants = (await paired.owner.rpc<PeerList>("a2a.peer.list", {})).grants;
    expect(grants.find((grant) => grant.grantId === paired.paired.grantId)?.state).toBe("active");
    const imported = (await paired.requester.rpc<ImportedList>("a2a.imported.list", {})).imported;
    expect(imported.map((row) => row.localAgentId)).toEqual([paired.paired.importedAgentId]);
    expect(paired.paired.dispatchable, paired.paired.reason).toBe(true);

    // No agent turn on either side ever held the code in a way it could enter it: the owner's
    // approval above is the only `a2a.pair.approve`, and it was the person's.
    const answers = await toolAnswers(paired.requester, told.sessionKey!);
    expect(answers).toHaveLength(2);
  });

  it("carries a message across the connection the agent made, answered by the agent on the other instance", async () => {
    const { ask } = await exchangeBySend(paired, { label: "agent-paired" });
    expect(await hostedChatText(paired)).toContain(ask);
  });
});
